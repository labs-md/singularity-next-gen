import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { defineModule, openKernel, type Command } from "./index";

const facts = defineModule({ name: "facts", projections: {},
  events: { "fact.changed": { v: 1, schema: { type: "number" } } },
  commands: { "fact.change": { schema: { type: "number" }, border: (_, cmd) => cmd.input > 10,
    decide: (_, cmd) => cmd.input < 0 ? { refusal: "Negative fact." } :
      { events: [{ stream: "fact:a", type: "fact.changed", v: 1, data: cmd.input }] } } },
});
const person = { id: "owner", kind: "person" } as const;
const worker = { id: "worker", kind: "agent" } as const;
const selection = { id: "desk", task: "fact.change" };
const definition = { id: "desk", area: "facts", holder: "worker", intents: ["i"], budget: 5,
  tasks: [{ type: "fact.change", mode: "manual" }] };
let kernel: ReturnType<typeof openKernel>;
let serial: number;
let dir: string;
function send(type: string, input: unknown, actor: Command["actor"] = person, caseId?: string) {
  return kernel.intake({ id: String(++serial), type, input, actor, principal: actor.kind === "person" ? null : person.id,
    expects: {}, intent: { id: "i" }, ...(caseId ? { task: { seat: "desk", type: selection.task, caseId } } : {}) });
}
function change(value: number, actor: Command["actor"], id?: string) { return send(selection.task, value, actor, id); }
function activate() { return send("seat.activate", selection); }
async function shadow(options = {}) {
  expect(await send("seat.create", { ...definition, ...options })).toHaveProperty("status", "accepted");
  expect(await send("seat.shadow", selection)).toHaveProperty("status", "accepted");
}
beforeEach(async () => {
  serial = 0;
  dir = mkdtempSync(join(tmpdir(), "seat-"));
  kernel = openKernel(join(dir, "space.db"), [facts], { clock: () => new Date(0), spaceIdGenerator: () => "space", idGenerator: () => String(++serial) });
  kernel.bootstrap("owner");
  await send("intent.set", { id: "i", goal: "Measure", why: "Check", check: "Count", owner: "owner", whatWouldChange: "Evidence" });
  await send("identity.register", { id: "worker", kind: "agent" });
  await send("delegation.grant", { agent: "worker", principal: "owner", cap: [selection.task, "seat.activate"] });
});
afterEach(() => { kernel.space.close(); rmSync(dir, { recursive: true, force: true }); });

test("a manual seat stores its definition and only a person can perform its task", async () => {
  const result = await send("seat.create", definition);
  expect(result).toMatchObject({ status: "accepted", events: [expect.objectContaining({ type: "seat.created",
    stream: "seat:desk", data: { ...definition, minCases: 20, minAgreement: 0.95 } }), expect.anything()] });
  expect(await change(1, worker)).toHaveProperty("code", "invalid_input");
  expect(await change(1, person)).toHaveProperty("status", "accepted");
  expect(await activate()).toHaveProperty("code", "invalid_input");
  expect(await send("seat.create", { ...definition, id: "other" })).toHaveProperty("code", "invalid_input");
});
test("creation refuses live mode and invalid thresholds", async () => {
  for (const overrides of [{ tasks: [{ type: selection.task, mode: "live" }] }, { minCases: 0 }, { minCases: 1.5 },
    { minAgreement: -1 }, { minAgreement: 1.1 }, { holder: "absent" }]) {
    expect(await send("seat.create", { ...definition, ...overrides })).toHaveProperty("code", "invalid_input");
  }
  expect(kernel.space.streamVersion("seat:desk")).toBe(0);
});
test("shadow proposals are case-specific and only completed personal commands supply evidence", async () => {
  await shadow();
  expect(await change(1, worker)).toHaveProperty("code", "invalid_input");
  expect(await change(1, worker, "a")).toHaveProperty("status", "accepted");
  expect(await change(1, worker, "a")).toHaveProperty("code", "invalid_input");
  expect(await change(1, person, "other")).toHaveProperty("code", "invalid_input");
  expect(await change(-1, person, "a")).toHaveProperty("code", "refused_by_module");
  expect(kernel.space.streamVersion("fact:a")).toBe(0);
  expect(await change(2, person, "a")).toMatchObject({ status: "accepted", events: [expect.anything(), expect.objectContaining({
    type: "shadow.compared", data: { task: selection.task, caseId: "a", matched: false,
      differences: { input: { proposed: 1, actual: 2 } }, wrongBorder: false } })] });
  expect(await change(2, person, "a")).toHaveProperty("code", "invalid_input");
  await send("delegation.revoke", { agent: "worker", principal: "owner" });
  expect(await change(1, worker, "b")).toHaveProperty("code", "not_delegated");
});
test("default activation needs twenty compared cases and at least 95 percent agreement", async () => {
  await shadow();
  for (let i = 1; i <= 20; i++) {
    await change(1, worker, String(i));
    await change(i === 1 ? 2 : 1, person, String(i));
    if (i === 19) expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  }
  expect(await send("seat.activate", selection, worker)).toHaveProperty("code", "outside_role");
  expect(await activate()).toHaveProperty("status", "accepted");
  expect(await change(12, worker, "live")).toHaveProperty("status", "held");
  expect(kernel.space.streamVersion("fact:a")).toBe(20);
});
test("a mismatch below the agreement threshold prevents activation", async () => {
  await shadow({ minCases: 1 });
  await change(1, worker, "a");
  await change(2, person, "a");
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
});
test("an unchecked or incorrect border proposal prevents activation at any agreement threshold", async () => {
  await shadow({ minCases: 1, minAgreement: 0 });
  await change(1, worker, "a");
  await change(1, person, "a");
  expect(await change(11, worker, "b")).toHaveProperty("status", "accepted");
  expect(kernel.space.read().some(e => e.type === "gate.held")).toBe(false);
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  expect(await change(11, person, "b")).toHaveProperty("status", "held");
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  expect(await change(2, person, "b")).toMatchObject({ events: [expect.anything(),
    expect.objectContaining({ data: expect.objectContaining({ wrongBorder: true }) })] });
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
});
