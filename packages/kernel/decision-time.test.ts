import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { administer, approvalDigest, defineModule, openKernel, type AdministrationCommand, type Command } from "./index";

// A rule that depends on time: a door may open only from a given moment, and opening it is a border.
const seen: string[] = [];
const doors = defineModule({
  name: "doors",
  events: { "door.opened": { v: 1, schema: { type: "string" } } },
  projections: {},
  commands: {
    "door.open": {
      schema: { type: "object", properties: { id: { type: "string" }, from: { type: "string" } } },
      border: true,
      decide(_, cmd, { now }) {
        seen.push(now.toISOString());
        if (now.toISOString() < cmd.input.from) return { refusal: "The door opens at " + cmd.input.from + "." };
        return { events: [{ stream: "door:" + cmd.input.id, type: "door.opened", v: 1, data: now.toISOString() }] };
      },
    },
  },
});

let dir: string;
let kernel: ReturnType<typeof openKernel>;
let time: number;
let ids: number;
const person = { kind: "person", id: "p" } as const;
const at = (ms: number) => new Date(ms).toISOString();
function setup(action: Pick<AdministrationCommand, "type" | "input">) {
  return administer(kernel.space, { ...action, id: "setup-" + ++ids, actor: { kind: "kernel", id: "setup" }, principal: null } as AdministrationCommand);
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "decision-time-"));
  time = 1_000_000;
  ids = 0;
  seen.length = 0;
  kernel = openKernel(join(dir, "space.db"), [doors], { clock: () => new Date(time), idGenerator: () => String(++ids) });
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

test("decide receives the time its events will carry, and a held command is decided again at release", async () => {
  const signer = await key();
  const open: Command = { id: "open", actor: person, principal: null, type: "door.open",
    input: { id: "a", from: at(2_000_000) }, intent: { id: "i" }, expects: {} };
  // Too early: refused at intake, nothing held.
  expect(await kernel.intake(open)).toMatchObject({ status: "refused", code: "refused_by_module" });
  expect(seen).toEqual([at(1_000_000)]);
  // Held once the time has come, then released later: the decision and the event use the release time.
  time = 2_000_000;
  const held = { ...open, id: "open-later" };
  expect(await kernel.intake(held)).toEqual({ status: "held" });
  time = 3_000_000;
  const signature = Buffer.from(await crypto.subtle.sign("Ed25519", signer, approvalDigest(kernel.space.id, held))).toString("base64");
  const result = await kernel.intake({ ...open, id: "approve", type: "gate.approve", input: { held: held.id, device: "device", signature } });
  expect(result).toHaveProperty("status", "accepted");
  const opened = kernel.space.read({ stream: "door:a" });
  expect(opened.map(e => [e.at, e.data])).toEqual([[at(3_000_000), at(3_000_000)]]);
  expect(seen.at(-1)).toBe(at(3_000_000));
});

test("decision time never goes back before the last event, even if the clock does", async () => {
  time = 5_000_000;
  setup({ type: "role.set", input: { id: "other", permits: [] } });
  time = 4_000_000;
  expect(kernel.space.now().toISOString()).toBe(at(5_000_000));
  await kernel.intake({ id: "early", actor: person, principal: null, type: "door.open",
    input: { id: "b", from: at(4_500_000) }, intent: { id: "i" }, expects: {} });
  expect(seen).toEqual([at(5_000_000)]);
});
