import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { administer, defineModule, openKernel, rebuild, type AdministrationCommand, type Command, type Projection } from "./index";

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
    "fact.send": { schema: { type: "string" }, border: true, decide() { throw new Error("Held command ran"); } },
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
const permits = ["fact.add", "fact.send", "fact.break", "fact.missing", "intent.retire"];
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
  expect(kernel.intake({ ...command, ...changes })).toMatchObject({ status: "refused", code, message: expect.any(String) });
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
    expect(kernel.intake(command)).toMatchObject({ status: "accepted", events: [{ data: 3 }, { data: 3 }] });
    const before = kernel.space.read();
    expect(kernel.intake(command)).toEqual({ status: "held" });
    expect(kernel.intake({ ...command, type: "fact.send", input: "" })).toEqual({ status: "held" });
    expect(() => kernel.intake({ ...command, type: "fact.break", input: "" })).toThrow();
    expect(kernel.space.read()).toEqual(before);
    expect(kernel.space.verifyLog()).toEqual({ ok: true });
  } finally { writer.space.close(); }
});

test("historical projections replay latest schemas through inclusive sequence and time boundaries", () => {
  const count: Projection<number[]> = { init: () => [], apply: (state, e) =>
    e.type === "fact.added" ? [...state, e.data as number] : state };
  const old = kernel.space.append({ ...command, type: "fact.added", v: 1, data: "2", command: "previous",
    stream: "fact:a", intent: { id: "i", v: 1 } });
  kernel.intake(command);
  expect(rebuild(kernel.space, count, { throughSeq: old.seq - 1 })).toEqual([]);
  expect(rebuild(kernel.space, count, { throughTime: new Date(old.at) })).toEqual([2]);
  expect(rebuild(kernel.space, count, { throughSeq: old.seq + 1 })).toEqual([2, 3]);
  expect(rebuild(kernel.space, count)).toEqual([2, 3, 2]);
  expect(rebuild(kernel.space, facts.projections.total)).toBe(7);
});
