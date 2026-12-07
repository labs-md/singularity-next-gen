import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { administer, approvalDigest, defineModule, openKernel, type AdministrationCommand, type Command } from "./index";

// Rules that depend on time: a door opens only within a window, and opening it is a border.
// Each decision records the time it saw in every event it produces.
const seen: string[] = [];
const doors = defineModule({
  name: "doors",
  events: { "door.opened": { v: 1, schema: { type: "string" } } },
  projections: {},
  commands: {
    "door.open": {
      schema: { type: "object", properties: { id: { type: "string" }, from: { type: "string" }, until: { type: "string" } } },
      border: true,
      decide(_, cmd, { now }) {
        const time = now.toISOString();
        seen.push(time);
        if (time < cmd.input.from) return { refusal: "The door opens at " + cmd.input.from + "." };
        if (time > cmd.input.until) return { refusal: "The door closed at " + cmd.input.until + "." };
        const event = { type: "door.opened", v: 1, data: time } as const;
        return { events: [{ ...event, stream: "door:" + cmd.input.id }, { ...event, stream: "log:" + cmd.input.id }] };
      },
    },
  },
});

let dir: string;
let kernel: ReturnType<typeof openKernel>;
let time: number;
let step: number;
let ids: number;
const person = { kind: "person", id: "p" } as const;
const at = (ms: number) => new Date(ms).toISOString();
function setup(action: Pick<AdministrationCommand, "type" | "input">) {
  return administer(kernel.space, { ...action, id: "setup-" + ++ids, actor: { kind: "kernel", id: "setup" }, principal: null } as AdministrationCommand);
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "decision-time-"));
  time = 1_000_000;
  step = 0;
  ids = 0;
  seen.length = 0;
  // The clock moves by `step` on every read, the way a real clock moves during a command.
  kernel = openKernel(join(dir, "space.db"), [doors], { clock: () => new Date(time += step), idGenerator: () => String(++ids) });
  setup({ type: "identity.register", input: { id: "p", kind: "person" } });
  setup({ type: "role.set", input: { id: "keeper", permits: ["door.open", "gate.approve"] } });
  setup({ type: "identity.assign", input: { id: "p", roles: ["keeper"] } });
  setup({ type: "intent.set", input: { id: "i", goal: "Open", why: "Test", check: "Look", owner: "p", whatWouldChange: "Evidence" } });
});
afterEach(() => { kernel.space.close(); rmSync(dir, { recursive: true, force: true }); });

// Public Ed25519 test vector from RFC 8032, section 7.1.
async function key() {
  const raw = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
  setup({ type: "identity.registerkey", input: { id: "p", device: "device", publicKey: Buffer.from(raw, "hex").toString("base64") } });
  return crypto.subtle.importKey("pkcs8", Buffer.from("302e020100300506032b657004220420" +
    "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex"), "Ed25519", false, ["sign"]);
}
async function approve(signer: CryptoKey, held: Command) {
  const signature = Buffer.from(await crypto.subtle.sign("Ed25519", signer, approvalDigest(kernel.space.id, held))).toString("base64");
  return kernel.intake({ ...held, id: "approve-" + held.id, type: "gate.approve", input: { held: held.id, device: "device", signature } });
}
function door(id: string, from: number, until: number): Command {
  return { id, actor: person, principal: null, type: "door.open", input: { id, from: at(from), until: at(until) }, intent: { id: "i" }, expects: {} };
}

test("decide receives the time its events carry, even while the clock moves", async () => {
  const signer = await key();
  step = 1; // One millisecond per clock read.
  const held = door("a", 0, 9_000_000);
  expect(await kernel.intake(held)).toEqual({ status: "held" });
  expect(await approve(signer, held)).toHaveProperty("status", "accepted");
  const opened = kernel.space.read().filter(e => e.type === "door.opened");
  expect(opened).toHaveLength(2);
  // Both events of the decision carry exactly the time the release decision saw.
  const released = seen.at(-1)!;
  expect(opened.map(e => e.at)).toEqual([released, released]);
  expect(opened.map(e => e.data)).toEqual([released, released]);
  expect(kernel.space.verifyLog()).toEqual({ ok: true });
});

test("a command too early is refused, and a held command is decided again at release", async () => {
  const signer = await key();
  expect(await kernel.intake(door("early", 2_000_000, 9_000_000))).toMatchObject({ status: "refused", code: "refused_by_module" });
  expect(kernel.space.read().some(e => e.type.startsWith("gate."))).toBe(false);
  // Held while the window is open, released after it closed: refused at release, no door event.
  const late = door("late", 0, 1_500_000);
  expect(await kernel.intake(late)).toEqual({ status: "held" });
  time = 2_000_000;
  expect(await approve(signer, late)).toMatchObject({ status: "refused" });
  expect(kernel.space.read().some(e => e.type === "door.opened")).toBe(false);
  expect(seen.at(-1)).toBe(at(2_000_000));
});

test("decision time never goes back before the last event, even if the clock does", async () => {
  time = 5_000_000;
  setup({ type: "role.set", input: { id: "other", permits: [] } });
  time = 4_000_000;
  expect(kernel.space.now().toISOString()).toBe(at(5_000_000));
  const signer = await key();
  const held = door("b", 4_500_000, 9_000_000);
  expect(await kernel.intake(held)).toEqual({ status: "held" });
  expect(seen).toEqual([at(5_000_000)]);
  expect(await approve(signer, held)).toHaveProperty("status", "accepted");
  const opened = kernel.space.read({ stream: "door:b" });
  expect(opened.map(e => e.at)).toEqual([at(5_000_000)]);
  expect(seen.at(-1)).toBe(at(5_000_000));
});
