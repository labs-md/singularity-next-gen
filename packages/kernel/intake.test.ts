import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalDigest, administer, defineModule, openKernel, rebuild, type AdministrationCommand, type Command, type Projection } from "./index";

import { pending } from "./gate";

const total: Projection<number> = {
  init: () => 0,
  apply: (sum, event) => event.type === "fact.added" ? sum + Number(event.data) : sum,
};
const facts = defineModule({
  name: "facts",
  events: { "fact.added": [
    { v: 1, schema: { type: "string" } },
    { v: 2, schema: { type: "number" }, upcast: old => Number(old) },
  ] },
  projections: { total },
  commands: {
    "fact.add": {
      schema: { type: "number" },
      border: (state, cmd) => state.total + cmd.input > 10,
      decide(state, cmd) {
        if (cmd.input <= 0) return { refusal: "Expected a positive amount." };
        const event = { stream: "fact:a", type: "fact.added", v: 2, data: cmd.input };
        return { events: [event, { ...event, stream: "fact:b", data: state.total }] };
      },
    },
    "fact.send": { schema: { type: "string" }, border: true, decide: () => ({ events: [] }) },
    "fact.break": { schema: { type: "string" }, decide: () => ({ events: [
      { stream: "fact:a", type: "fact.added", v: 1, data: "1" },
      { stream: "fact:a", type: "fact.added", v: 2, data: "invalid" },
    ] }) },
  },
});

let dir: string;
let kernel: ReturnType<typeof openKernel>;
let tick: number;
function open() { return openKernel(join(dir, "space.db"), [facts], {
  clock: () => new Date(tick * 1000), idGenerator: () => String(++tick),
}); }
const person = { kind: "person", id: "p" } as const;
const actor = { kind: "agent", id: "a" } as const;
const command: Command = { id: "command", actor, principal: "p", type: "fact.add", input: 3, intent: { id: "i" }, expects: {} };
type Action<C> = C extends AdministrationCommand ? Pick<C, "type" | "input"> : never;
function setup(action: Action<AdministrationCommand>) {
  return administer(kernel.space, { ...action, id: "setup", actor: { kind: "kernel", id: "setup" }, principal: null });
}
const permits = ["gate.approve", "fact.add", "fact.send", "fact.break", "fact.missing", "intent.retire"];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "commands-"));
  tick = 0;
  kernel = open();
  setup({ type: "identity.register", input: { id: "p", kind: "person" } });
  setup({ type: "identity.register", input: { id: "a", kind: "agent" } });
  setup({ type: "role.set", input: { id: "writer", permits } });
  setup({ type: "identity.assign", input: { id: "p", roles: ["writer"] } });
  setup({ type: "delegation.grant", input: { agent: "a", principal: "p", cap: permits } });
  setup({ type: "intent.set", input: { id: "i", goal: "Add", why: "Measure", check: "Count", owner: "p", whatWouldChange: "Evidence" } });
});
afterEach(() => { kernel.space.close(); rmSync(dir, { recursive: true, force: true }); });

function refused(changes: Partial<Command>, code: string) {
  const before = kernel.space.read().length;
  expect(kernel.intake({ ...command, id: crypto.randomUUID(), ...changes })).toMatchObject({ status: "refused", code, message: expect.any(String) });
  expect(kernel.space.read()).toHaveLength(before);
}

test("intake returns the first applicable refusal without appending", () => {
  refused({ actor: { ...actor, id: "unknown" }, principal: null }, "actor_unknown");
  refused({ actor: { ...person, id: "a" } }, "actor_unknown");
  refused({ principal: null, type: "never" }, "not_delegated");
  refused({ principal: "other" }, "not_delegated");
  refused({ type: "never", intent: null }, "outside_role");
  refused({ actor: person, type: "never" }, "outside_role");
  refused({ actor: person, principal: "other" }, "not_delegated");
  refused({ type: "fact.missing", intent: null, expects: { missing: 1 } }, "intent_inactive");
  refused({ intent: { id: "missing" } }, "intent_inactive");
  refused({ type: "fact.missing", expects: { missing: 1 } }, "stale");
  refused({ type: "fact.missing", input: false }, "module_unknown");
  refused({ input: false }, "invalid_input");
  refused({ id: "" }, "invalid_input");
  refused({ expects: { stream: -1 } }, "invalid_input");
  refused({ input: -1 }, "refused_by_module");
  setup({ type: "delegation.grant", input: { agent: "a", principal: "p", cap: [] } });
  refused({ intent: null }, "outside_cap");
  setup({ type: "delegation.revoke", input: { agent: "a", principal: "p" } });
  refused({}, "not_delegated");
  setup({ type: "identity.deactivate", input: { id: "a" } });
  refused({}, "actor_unknown");
});

test("administration checks authority and input but can run without an intent", () => {
  const retire = { type: "intent.retire", input: { id: "i" }, intent: null, actor: person };
  refused({ ...retire, input: {} }, "invalid_input");
  expect(kernel.intake({ ...command, ...retire })).toMatchObject({ status: "accepted", events: [{ intent: null }] });
  refused({}, "intent_inactive");
  refused(retire, "refused_by_module");
  refused({ ...retire, type: "role.set" }, "outside_role");
});

test("decisions use replayed state and append atomic, attributed events", () => {
  const writer = open();
  try {
    const first = writer.intake({ ...command, expects: { "fact:a": 0 } });
    expect(first).toMatchObject({ status: "accepted", events: [
      { actor, principal: "p", intent: { id: "i", v: 1 }, command: "command", stream: "fact:a", data: 3 },
      { stream: "fact:b", data: 0 },
    ] });
    refused({ expects: { "fact:a": 0 } }, "stale");
    expect(kernel.intake({ ...command, id: "next" })).toMatchObject({ status: "accepted", events: [{ data: 3 }, { data: 3 }] });
    expect(kernel.intake({ ...command, id: "later" })).toEqual({ status: "held" });
    expect(kernel.intake({ ...command, id: "send", type: "fact.send", input: "" })).toEqual({ status: "held" });
    const before = kernel.space.read();
    expect(before.slice(-2).map(e => e.type)).toEqual(["gate.held", "gate.held"]);
    expect(() => kernel.intake({ ...command, id: "break", type: "fact.break", input: "" })).toThrow();
    expect(kernel.space.read()).toEqual(before);
    expect(kernel.space.verifyLog()).toEqual({ ok: true });
  } finally { writer.space.close(); }
});

test("historical projections replay latest schemas through inclusive sequence and time boundaries", () => {
  const count: Projection<number[]> = { init: () => [], apply: (state, e) =>
    e.type === "fact.added" ? [...state, e.data as number] : state };
  const old = kernel.space.append({ ...command, type: "fact.added", v: 1, data: "2", command: "previous",
    stream: "fact:a", intent: { id: "i", v: 1 } });
  tick++; // Time passes before the next command.
  kernel.intake(command);
  expect(rebuild(kernel.space, count, { throughSeq: old.seq - 1 })).toEqual([]);
  expect(rebuild(kernel.space, count, { throughTime: new Date(old.at) })).toEqual([2]);
  expect(rebuild(kernel.space, count, { throughSeq: old.seq + 1 })).toEqual([2, 3]);
  expect(rebuild(kernel.space, count)).toEqual([2, 3, 2]);
  expect(rebuild(kernel.space, facts.projections.total)).toBe(7);
});

test("code and connectors act only for a person, inside a delegation", () => {
  for (const kind of ["code", "connector"] as const) {
    setup({ type: "identity.register", input: { id: kind, kind } });
    const as = { actor: { kind, id: kind } };
    refused({ ...as, principal: null }, "not_delegated");
    refused({ ...as, principal: null, type: "role.set", intent: null, input: { id: "all", permits: ["*"] } }, "not_delegated");
    refused({ ...as, principal: null, type: "identity.register", intent: null, input: { id: "x", kind: "person" } }, "not_delegated");
    refused({ ...as }, "not_delegated");
    setup({ type: "delegation.grant", input: { agent: kind, principal: "p", cap: ["fact.add"] } });
    expect(kernel.intake({ ...command, id: kind, ...as, input: 1 })).toMatchObject({ status: "accepted" });
    refused({ ...as, type: "fact.send", input: "" }, "outside_cap");
  }
});

test("a person can only delegate their own authority", () => {
  setup({ type: "identity.register", input: { id: "q", kind: "person" } });
  setup({ type: "role.set", input: { id: "delegator", permits: ["delegation.grant", "delegation.revoke"] } });
  setup({ type: "identity.assign", input: { id: "q", roles: ["delegator"] } });
  const asQ = { actor: { kind: "person", id: "q" } as const, principal: null, intent: null };
  refused({ ...asQ, type: "delegation.grant", input: { agent: "a", principal: "p", cap: ["fact.add"] } }, "not_delegated");
  refused({ ...asQ, type: "delegation.revoke", input: { agent: "a", principal: "p" } }, "not_delegated");
  // q may delegate only what q holds, and q holds no payment-like permission.
  refused({ ...asQ, type: "delegation.grant", input: { agent: "a", principal: "q", cap: ["fact.add"] } }, "refused_by_module");
  expect(kernel.intake({ ...command, ...asQ, type: "delegation.grant",
    input: { agent: "a", principal: "q", cap: ["delegation.grant"] } })).toMatchObject({ status: "accepted" });
});

test("malformed commands are refused, not thrown", () => {
  for (const bad of [null, 1, "x", {}, { actor: null, type: "fact.add" }]) {
    expect(kernel.intake(bad as unknown as Command)).toMatchObject({ status: "refused", code: "invalid_input" });
  }
});

test("a new space is set up once, by its owner, and only an owner can grant every permission", () => {
  const fresh = openKernel(join(dir, "fresh.db"), [facts], { clock: () => new Date(0), idGenerator: () => crypto.randomUUID() });
  try {
    const admin = { get id() { return crypto.randomUUID(); }, principal: null, intent: null, expects: {} };
    expect(fresh.intake({ ...admin, actor: { kind: "person", id: "o" }, type: "role.set", input: { id: "r", permits: ["fact.add"] } }))
      .toMatchObject({ status: "refused", code: "actor_unknown" });
    expect(fresh.bootstrap("o")).toHaveLength(3);
    expect(() => fresh.bootstrap("o")).toThrow("already set up");
    const owner = { ...admin, get id() { return crypto.randomUUID(); }, actor: { kind: "person", id: "o" } as const };
    expect(fresh.intake({ ...owner, type: "identity.register", input: { id: "m", kind: "person" } })).toMatchObject({ status: "accepted" });
    expect(fresh.intake({ ...owner, type: "role.set", input: { id: "admin", permits: ["role.set", "identity.assign"] } })).toMatchObject({ status: "accepted" });
    expect(fresh.intake({ ...owner, type: "identity.assign", input: { id: "m", roles: ["admin"] } })).toMatchObject({ status: "accepted" });
    const manager = { ...admin, actor: { kind: "person", id: "m" } as const };
    expect(fresh.intake({ ...manager, type: "role.set", input: { id: "all", permits: ["*"] } }))
      .toMatchObject({ status: "refused", code: "outside_role" });
    expect(fresh.intake({ ...owner, type: "role.set", input: { id: "all", permits: ["*"] } })).toMatchObject({ status: "accepted" });
    expect(fresh.space.verifyLog()).toEqual({ ok: true });
  } finally { fresh.space.close(); }
});

test("subscribers receive events at their latest version", () => {
  kernel.space.append({ ...command, type: "fact.added", v: 1, data: "2", command: "previous",
    stream: "fact:a", intent: { id: "i", v: 1 } });
  const event = kernel.space.subscribe("totals", ["fact.added"]).next();
  expect(event).toMatchObject({ type: "fact.added", v: 2, data: 2 });
});

test("ownership can only be changed by an owner in person, and a space always keeps an owner", () => {
  const fresh = openKernel(join(dir, "owners.db"), [facts], { clock: () => new Date(0), idGenerator: () => crypto.randomUUID() });
  try {
    fresh.bootstrap("o");
    const run = (as: string, type: string, input: unknown, kind: "person" | "agent" = "person", principal: string | null = null) =>
      fresh.intake({ id: crypto.randomUUID(), actor: { kind, id: as }, principal, type, input, intent: null, expects: {} });
    const ok = (result: unknown) => expect(result).toMatchObject({ status: "accepted" });
    const no = (result: unknown, code: string) => expect(result).toMatchObject({ status: "refused", code });
    ok(run("o", "identity.register", { id: "m", kind: "person" }));
    ok(run("o", "role.set", { id: "admin", permits: ["identity.assign", "role.set", "identity.deactivate", "identity.registerkey"] }));
    ok(run("o", "identity.assign", { id: "m", roles: ["admin"] }));

    // A manager with every administration permission still cannot touch ownership.
    no(run("m", "identity.assign", { id: "m", roles: ["admin", "owner"] }), "outside_role");
    no(run("m", "role.set", { id: "owner", permits: [] }), "outside_role");
    no(run("m", "role.set", { id: "all", permits: ["*"] }), "outside_role");
    no(run("m", "identity.deactivate", { id: "o" }), "outside_role");
    no(run("m", "identity.assign", { id: "o", roles: [] }), "outside_role");

    // An approval key can only be registered by its person, in person.
    const key = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";
    no(run("m", "identity.registerkey", { id: "o", device: "d", publicKey: key }), "outside_role");
    ok(run("m", "identity.registerkey", { id: "m", device: "d", publicKey: key }));

    // An agent acting for the owner cannot change ownership either.
    ok(run("o", "identity.register", { id: "bot", kind: "agent" }));
    ok(run("o", "delegation.grant", { agent: "bot", principal: "o", cap: ["identity.assign", "identity.registerkey"] }));
    no(run("bot", "identity.assign", { id: "m", roles: ["owner"] }, "agent", "o"), "outside_role");
    no(run("bot", "identity.registerkey", { id: "o", device: "bot", publicKey: key }, "agent", "o"), "outside_role");

    ok(run("o", "role.set", { id: "reader", permits: ["fact.add"] }));
    ok(run("o", "identity.assign", { id: "bot", roles: ["reader"] }));
    no(run("o", "role.set", { id: "reader", permits: ["*"] }), "refused_by_module");

    // The last owner cannot be removed, by anyone, including themselves.
    no(run("o", "identity.deactivate", { id: "o" }), "refused_by_module");
    no(run("o", "identity.assign", { id: "o", roles: [] }), "refused_by_module");
    no(run("o", "role.set", { id: "owner", permits: ["fact.add"] }), "refused_by_module");

    // With a second owner, the first can step down.
    ok(run("o", "identity.assign", { id: "m", roles: ["admin", "owner"] }));
    ok(run("o", "identity.deactivate", { id: "o" }));
    no(run("m", "identity.deactivate", { id: "m" }), "refused_by_module");
    expect(fresh.space.verifyLog()).toEqual({ ok: true });
  } finally { fresh.space.close(); }
});

const held: Command = { ...command, id: "pending", input: 11, expects: { "fact:a": 0 } };

// Public Ed25519 test vectors from RFC 8032, section 7.1.
async function registerDevice(id = "p", second = false) {
  const seed = second ? "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb"
    : "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
  const raw = second ? "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"
    : "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
  setup({ type: "identity.registerkey", input: { id, device: "device", publicKey: Buffer.from(raw, "hex").toString("base64") } });
  return crypto.subtle.importKey("pkcs8", Buffer.from("302e020100300506032b657004220420" + seed, "hex"), "Ed25519", false, ["sign"]);
}

async function approval(key: CryptoKey, target = held, space = kernel.space.id) {
  const bytes = await crypto.subtle.sign("Ed25519", key, approvalDigest(space, target));
  return { ...command, id: "approve", type: "gate.approve", actor: person,
    input: { held: target.id, device: "device", signature: Buffer.from(bytes).toString("base64") } };
}

test("a matching border proposal counts only after signed execution and activates only its task", async () => {
  setup({ type: "role.set", input: { id: "writer", permits: [...permits, "seat.create", "seat.activate"] } });
  const key = await registerDevice();
  const task = { seat: "desk", type: "fact.add", caseId: "first" };
  const create = { ...command, actor: person, type: "seat.create", input: { id: "desk", holder: "a", area: "facts",
    budget: 2, intents: ["i"], minCases: 1, tasks: ["fact.add", "fact.send"].map(type => ({ type, mode: "shadow" })) } };
  expect(await kernel.intake(create)).toHaveProperty("status", "accepted");
  expect(await kernel.intake({ ...held, task })).toMatchObject({ events: [{ type: "shadow.proposed", data: { border: true } }] });
  const actual = { ...held, actor: person, id: "actual", task };
  expect(await kernel.intake(actual)).toEqual({ status: "held" });
  const activate = { ...command, actor: person, id: "switch", type: "seat.activate", input: { id: "desk", task: task.type } };
  expect(await kernel.intake(activate)).toHaveProperty("code", "insufficient_evidence");
  expect(await kernel.intake(await approval(key, actual))).toHaveProperty("status", "accepted");
  kernel.space.close();
  kernel = open();
  expect(await kernel.intake(activate)).toHaveProperty("status", "accepted");
  expect(await kernel.intake({ ...activate, id: "other-task", input: { id: "desk", task: "fact.send" } })).toHaveProperty("code", "insufficient_evidence");
  const live = { ...command, id: "live", input: 11, task: { ...task, caseId: "live" } };
  expect(await kernel.intake(live)).toEqual({ status: "held" });
  const changed = { ...live, id: "changed-mode" };
  expect(await kernel.intake(changed)).toHaveProperty("status", "held");
  expect(await kernel.intake({ ...live, id: "other-hold" })).toEqual({ status: "held" });
  expect(await kernel.intake({ ...await approval(key, live), id: "release-live" })).toHaveProperty("status", "accepted");
  expect(await kernel.intake({ ...await approval(key, { ...live, id: "other-hold" }), id: "release-other" })).toHaveProperty("code", "budget_exhausted");
  setup({ type: "role.set", input: { id: "writer", permits: [...permits, "seat.shadow"] } });
  expect(await kernel.intake({ ...activate, id: "reset", type: "seat.shadow" })).toHaveProperty("status", "accepted");
  expect(await kernel.intake({ ...await approval(key, changed), id: "release-changed" })).toHaveProperty("code", "task_restricted");
});

test.each([{ streams: ["fact:b"] }, { streamPrefixes: ["fact:"] }])("approval rechecks stream claims %j across the batch", async claim => {
  setup({ type: "role.set", input: { id: "writer", permits: [...permits, "seat.create"] } });
  const key = await registerDevice();
  expect(await kernel.intake(held)).toHaveProperty("status", "held");
  expect(await kernel.intake({ ...command, actor: person, type: "seat.create", input: {
    id: "desk", holder: "a", area: "facts", intents: ["i"], budget: 1,
    tasks: [{ type: "fact.send", mode: "shadow", ...claim }],
  } })).toHaveProperty("status", "accepted");
  expect(await kernel.intake(await approval(key))).toHaveProperty("code", "task_restricted");
  expect(kernel.space.streamVersion("fact:a")).toBe(0);
  expect(kernel.space.streamVersion("fact:b")).toBe(0);
});

test("approval survives reopening and executes the held command once under concurrent requests", async () => {
  const key = await registerDevice();
  expect(kernel.intake(held)).toEqual({ status: "held" });
  expect(kernel.intake(held)).toEqual({ status: "held" });
  expect(kernel.space.read({ stream: "gate:pending" })).toMatchObject([{ data: { command: held } }]);
  const request = { ...await approval(key), intent: null };
  kernel.space.close();
  kernel = open();
  const other = open();
  try {
    const results = await Promise.all([kernel.intake(request), other.intake(request)]);
    expect(results.map(r => r.status).sort()).toEqual(["accepted", "accepted"]);
    expect(kernel.space.read({ stream: "fact:a" })).toMatchObject([{ actor, principal: "p", command: held.id, data: 11 }]);
    expect(kernel.space.read({ stream: "gate:pending" }).at(-1)).toMatchObject({
      type: "gate.approved", actor: person, intent: { id: "i", v: 1 }, command: request.id, data: { signature: request.input.signature },
    });
    expect(await kernel.intake(request)).toEqual(results[0]);
  } finally { other.space.close(); }
});

test("only the principal's own device can approve the exact command in this space", async () => {
  const key = await registerDevice();
  setup({ type: "identity.register", input: { id: "other", kind: "person" } });
  setup({ type: "identity.assign", input: { id: "other", roles: ["writer"] } });
  const otherKey = await registerDevice("other", true);
  setup({ type: "identity.register", input: { id: "worker", kind: "code" } });
  kernel.intake(held);
  const proof = await approval(key);
  const wrongKey = await approval(otherKey);
  const before = kernel.space.read();
  for (const request of [
    { ...proof, actor }, { ...proof, actor: { id: "worker", kind: "code" as const } },
    wrongKey, { ...wrongKey, actor: { ...person, id: "other" }, principal: "other" },
    await approval(key, held, "other-space"), await approval(key, { ...held, input: 12 }),
    { ...proof, input: { ...proof.input, signature: "invalid" } },
    { ...proof, input: { ...proof.input, device: "unknown" } },
  ]) expect(await kernel.intake({ ...request, id: crypto.randomUUID() })).toMatchObject({ status: "refused", code: "approval_invalid" });
  expect(kernel.space.read()).toEqual(before);
});

test("a moved fact refuses the held command permanently", async () => {
  const key = await registerDevice();
  kernel.intake(held);
  const proof = await approval(key);
  kernel.intake(command);
  expect(await kernel.intake(proof)).toMatchObject({ status: "refused", code: "stale" });
  expect(kernel.space.read({ stream: "gate:pending" }).at(-1)).toMatchObject({ type: "gate.refused", data: { code: "stale" } });
  // Retrying the same approval returns its original answer; the held command stays closed.
  expect(await kernel.intake(proof)).toMatchObject({ status: "refused", code: "stale" });
  expect(await kernel.intake({ ...proof, id: "approve-again" })).toMatchObject({ status: "refused", code: "gate_closed" });
  expect(kernel.space.streamVersion("fact:a")).toBe(1);
});

test("approval checks the original delegation again", async () => {
  const key = await registerDevice();
  kernel.intake(held);
  setup({ type: "delegation.revoke", input: { agent: actor.id, principal: person.id } });
  expect(await kernel.intake(await approval(key))).toMatchObject({ status: "refused", code: "not_delegated" });
  expect(kernel.space.streamVersion("fact:a")).toBe(0);
});

test("decide sees the latest projection when approval succeeds", async () => {
  const key = await registerDevice();
  const target = { ...held, expects: {} };
  kernel.intake(target);
  kernel.intake(command);
  expect(await kernel.intake(await approval(key, target))).toMatchObject({ status: "accepted" });
  expect(kernel.space.read({ stream: "fact:b" }).at(-1)?.data).toBe(3);
});

test("a signed command expires at its deadline", async () => {
  const key = await registerDevice();
  const target = { ...held, expiresAt: new Date(60000).toISOString() };
  kernel.intake(target);
  tick = 59;
  expect(pending(kernel.space, target.id)?.command).toEqual(target);
  const head = kernel.space.head();
  tick = 60;
  expect(pending(kernel.space, target.id)).toBeUndefined();
  expect(kernel.space.head()).toBe(head);
  expect(await kernel.intake(await approval(key, target))).toMatchObject({ status: "refused", code: "gate_closed" });
  expect(kernel.space.read({ stream: "gate:pending" }).at(-1)?.type).toBe("gate.expired");
  expect(kernel.space.streamVersion("fact:a")).toBe(0);
});

test("agents cannot manage delegations or hold owner roles", () => {
  const fresh = openKernel(join(dir, "delegates.db"), [facts], { clock: () => new Date(0), idGenerator: () => crypto.randomUUID() });
  try {
    fresh.bootstrap("o");
    const run = (as: string, type: string, input: unknown, kind: "person" | "agent" = "person", principal: string | null = null) =>
      fresh.intake({ id: crypto.randomUUID(), actor: { kind, id: as }, principal, type, input, intent: null, expects: {} });
    expect(run("o", "identity.register", { id: "bot", kind: "agent" })).toMatchObject({ status: "accepted" });
    expect(run("o", "delegation.grant", { agent: "bot", principal: "o", cap: ["delegation.grant", "delegation.revoke"] }))
      .toMatchObject({ status: "accepted" });
    // The agent holds delegation.grant in its cap, but still cannot widen its own delegation.
    expect(run("bot", "delegation.grant", { agent: "bot", principal: "o", cap: ["delegation.grant", "role.set"] }, "agent", "o"))
      .toMatchObject({ status: "refused", code: "outside_role" });
    expect(run("bot", "delegation.revoke", { agent: "bot", principal: "o" }, "agent", "o"))
      .toMatchObject({ status: "refused", code: "outside_role" });
    expect(run("o", "identity.assign", { id: "bot", roles: ["owner"] }))
      .toMatchObject({ status: "refused", code: "refused_by_module" });
  } finally { fresh.space.close(); }
});

test("command receipts survive reopening and preserve the first decision", async () => {
  const result = await kernel.intake(command);
  const before = kernel.space.read();
  kernel.space.close();
  kernel = open();
  expect(await kernel.intake(command)).toEqual(result);
  expect(await kernel.intake({ ...command, input: 4 })).toMatchObject({ status: "refused", code: "invalid_input" });
  const missing = { ...command, id: "missing", intent: { id: "future" } };
  const refusal = await kernel.intake(missing);
  expect(refusal).toMatchObject({ status: "refused" });
  expect(kernel.space.read()).toEqual(before);
  setup({ type: "intent.set", input: { id: "future", goal: "Add", why: "Measure", check: "Count", owner: "p", whatWouldChange: "Evidence" } });
  // A refusal is not final: the retry is decided again, against the facts now. Once accepted, it is final.
  const accepted = await kernel.intake(missing);
  expect(accepted).toMatchObject({ status: "accepted" });
  expect(await kernel.intake(missing)).toEqual(accepted);
});

test("command ids are unique per space, and a retried held command reports where it stands", async () => {
  const key = await registerDevice();
  // Ids are space-wide. Clients use unpredictable ids, so another caller cannot claim one in advance.
  setup({ type: "identity.register", input: { id: "other", kind: "agent" } });
  setup({ type: "delegation.grant", input: { agent: "other", principal: "p", cap: permits } });
  expect(await kernel.intake({ ...held, actor: { kind: "agent", id: "other" }, input: 1, expects: {} }))
    .toMatchObject({ status: "accepted" });
  expect(kernel.intake(held)).toMatchObject({ status: "refused", code: "invalid_input" });
  const mine = { ...held, id: "mine", expects: { "fact:a": kernel.space.streamVersion("fact:a") } };
  expect(kernel.intake(mine)).toEqual({ status: "held" });
  expect(kernel.intake(mine)).toEqual({ status: "held" });
  kernel.intake({ ...command, id: "move" });
  expect(await kernel.intake(await approval(key, mine))).toMatchObject({ status: "refused", code: "stale" });
  expect(kernel.intake(mine)).toMatchObject({ status: "refused", code: "gate_closed" });
});

test("a held command past its deadline reports that it closed", () => {
  const late = { ...held, id: "late", expiresAt: new Date((tick + 5) * 1000).toISOString() };
  expect(kernel.intake(late)).toEqual({ status: "held" });
  tick += 10;
  expect(kernel.intake(late)).toMatchObject({ status: "refused", code: "gate_closed" });
});

test("a command recorded before receipts existed never runs twice", () => {
  kernel.space.append({ type: "fact.added", v: 2, stream: "fact:a", data: 1, actor, principal: "p",
    intent: { id: "i", v: 1 }, command: "legacy" });
  const before = kernel.space.read().length;
  expect(kernel.intake({ ...command, id: "legacy", input: 1 })).toMatchObject({
    status: "refused", code: "invalid_input", message: expect.stringContaining("original request cannot be confirmed"),
  });
  expect(kernel.space.read()).toHaveLength(before);
});

test("a retried held command reports that it ran once approved", async () => {
  const key = await registerDevice();
  expect(kernel.intake(held)).toEqual({ status: "held" });
  const approved = await kernel.intake(await approval(key));
  expect(approved).toMatchObject({ status: "accepted" });
  const retry = kernel.intake(held);
  expect(retry).toMatchObject({ status: "accepted" });
  expect((retry as { events: { stream: string }[] }).events.every(e => !e.stream.startsWith("gate:"))).toBe(true);
});

test("approval binds to the stored id of a space, even when names match", async () => {
  const other = openKernel(join(dir, "other.db"), [facts], { space: kernel.space.name });
  try {
    expect(other.space.id).toBeString();
    expect(other.space.id).not.toBe(kernel.space.id);
    const key = await registerDevice();
    expect(kernel.intake(held)).toEqual({ status: "held" });
    const request = await approval(key, held, other.space.id);
    expect(await kernel.intake(request)).toMatchObject({ status: "refused", code: "approval_invalid" });
  } finally { other.space.close(); }
});

test("only a person can revoke their own device and approvals use current keys", async () => {
  const key = await registerDevice();
  const keyPermits = [...permits, "identity.revokekey", "identity.registerkey"];
  setup({ type: "role.set", input: { id: "writer", permits: keyPermits } });
  setup({ type: "identity.register", input: { id: "q", kind: "person" } });
  setup({ type: "identity.assign", input: { id: "q", roles: ["writer"] } });
  setup({ type: "delegation.grant", input: { agent: "a", principal: "p", cap: keyPermits } });
  expect(kernel.intake(held)).toEqual({ status: "held" });
  const proof = await approval(key);
  const revoke = { type: "identity.revokekey", input: { id: "p", device: "device" } };
  refused(revoke, "outside_role");
  refused({ ...revoke, actor: { ...person, id: "q" }, principal: null }, "outside_role");
  const registered = kernel.space.read({ stream: "identity:p" }).at(-1)!.data as { publicKey: string };
  refused({ type: "identity.registerkey", actor: { ...person, id: "q" }, principal: null,
    input: { id: "q", device: "another", publicKey: registered.publicKey } }, "refused_by_module");
  expect(kernel.intake({ ...command, ...revoke, actor: person })).toMatchObject({ status: "accepted" });
  expect(await kernel.intake(proof)).toMatchObject({ status: "refused", code: "approval_invalid" });
  expect(kernel.space.streamVersion("fact:a")).toBe(0);
});

test("a hold without a command receipt keeps its original retry semantics", async () => {
  const key = await registerDevice();
  const late = { ...held, id: "deadline", expiresAt: new Date((tick + 10) * 1000).toISOString() };
  expect(kernel.intake(held)).toEqual({ status: "held" });
  expect(kernel.intake(late)).toEqual({ status: "held" });
  const db = new Database(join(dir, "space.db"));
  try { db.run("DELETE FROM command_receipts"); } finally { db.close(); }
  const head = kernel.space.head();
  expect(kernel.intake(held)).toEqual({ status: "held" });
  expect(kernel.intake({ ...held, input: 1 })).toMatchObject({ code: "invalid_input" });
  tick += 10;
  expect(kernel.intake(late)).toMatchObject({ code: "gate_closed" });
  expect(kernel.space.head()).toBe(head);
  expect(await kernel.intake(await approval(key))).toMatchObject({ status: "accepted" });
  const after = kernel.space.head();
  expect(kernel.intake(held)).toEqual({ status: "accepted", events: kernel.space.eventsOfCommand(held.id)
    .filter(event => !event.stream.startsWith("gate:")) });
  expect(kernel.space.head()).toBe(after);
});

test.each([3, 11])("signed execution records border disagreements for proposal %i", async input => {
  setup({ type: "role.set", input: { id: "writer", permits: [...permits, "seat.create", "seat.activate"] } });
  const key = await registerDevice();
  const task = { seat: "desk", type: "fact.add", caseId: "case" };
  const manage = { ...command, actor: person, principal: null };
  expect(await kernel.intake({ ...manage, type: "seat.create", input: { id: task.seat, holder: actor.id,
    area: "facts", intents: ["i"], budget: 1, minCases: 1, minAgreement: 0, tasks: [{ type: task.type, mode: "shadow" }] } }))
    .toHaveProperty("status", "accepted");
  const proposed = { ...held, expects: {}, task, input, expiresAt: "2070-01-01T00:00:00.000Z" };
  const actual = { ...proposed, id: "actual", actor: person, principal: null, expiresAt: "2071-01-01T00:00:00.000Z" };
  expect(await kernel.intake(proposed)).toHaveProperty("status", "accepted");
  if (input === 3) expect(await kernel.intake({ ...manage, id: "advance", input: 8 })).toHaveProperty("status", "accepted");
  expect(await kernel.intake(actual)).toHaveProperty("status", "held");
  expect(await kernel.intake(await approval(key, actual))).toHaveProperty("status", "accepted");
  const differences = { expiresAt: { proposed: proposed.expiresAt, actual: actual.expiresAt } };
  expect(kernel.space.eventsOfType("shadow.compared")[0].data).toEqual({
    task: task.type, caseId: task.caseId, matched: false, wrongBorder: true, differences });
  expect(await kernel.intake({ ...manage, id: "activate", type: "seat.activate", input: { id: task.seat, task: task.type } }))
    .toHaveProperty("code", "insufficient_evidence");
});

test("approval uses the remaining claims after a person narrows a prefix", async () => {
  setup({ type: "role.set", input: { id: "writer", permits: [...permits, "seat.create", "seat.narrow"] } });
  const key = await registerDevice();
  expect(await kernel.intake(held)).toHaveProperty("status", "held");
  const manage = { ...command, actor: person, principal: null };
  expect(await kernel.intake({ ...manage, type: "seat.create", input: {
    id: "desk", holder: "a", area: "facts", intents: ["i"], budget: 1,
    tasks: [{ type: "fact.send", mode: "shadow", streamPrefixes: ["fact:"] }],
  } })).toHaveProperty("status", "accepted");
  expect(await kernel.intake({ ...manage, id: "narrow", type: "seat.narrow", input: {
    id: "desk", task: "fact.send", streams: ["fact:c"], streamPrefixes: [],
  } })).toHaveProperty("status", "accepted");
  kernel.space.close();
  kernel = open();
  expect(await kernel.intake(await approval(key))).toHaveProperty("status", "accepted");
  expect(kernel.space.streamVersion("fact:b")).toBe(1);
});
