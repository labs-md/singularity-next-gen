import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { defineModule, openKernel, seatUsage, type Command } from "./index";

const facts = defineModule({ name: "facts", projections: { ready: { init: () => false, apply: (ready: boolean, event) => ready || event.type === "fact.changed" } },
  events: { "fact.changed": { v: 1, schema: { type: "number" } } },
  commands: { "fact.plain": { schema: { type: "number" }, decide: (state, cmd) => state.ready
    ? { events: [{ stream: "fact:a", type: "fact.changed", v: 1, data: cmd.input }] }
    : { refusal: "Fact is not ready." } }, "fact.other": { schema: { type: "string" }, decide: (_, cmd) => ({
    events: [{ stream: cmd.input, type: "fact.changed", v: 1, data: 1 }] }) }, "fact.change": { schema: { type: "number" }, border: (state, cmd) => cmd.input > 10 || (cmd.input === 10 && !state.ready),
    decide: (state, cmd) => cmd.input < 0 && !state.ready ? { refusal: "Negative fact." } :
      { events: [{ stream: "fact:a", type: "fact.changed", v: 1, data: cmd.input }] } } },
});
const person = { id: "owner", kind: "person" } as const;
const worker = { id: "worker", kind: "agent" } as const;
const selection = { id: "desk", task: "fact.change" };
const definition = { id: "desk", area: "facts", holder: "worker", intents: ["i"], budget: 30,
  tasks: [{ type: "fact.change", mode: "manual" }] };
let kernel: ReturnType<typeof openKernel>;
let serial: number;
let day: number;
let dir: string;
function send(type: string, input: unknown, actor: Command["actor"] = person, caseId?: string, taskType = selection.task) {
  return kernel.intake({ id: String(++serial), type, input, actor, principal: actor.kind === "person" ? null : person.id,
    expects: {}, intent: { id: "i" }, ...(caseId ? { task: { seat: "desk", type: taskType, caseId } } : {}) });
}
function change(value: number, actor: Command["actor"], id?: string) { return send(selection.task, value, actor, id); }
function activate() { return send("seat.activate", selection); }
async function shadow(options = {}) {
  expect(await send("seat.create", { ...definition, ...options })).toHaveProperty("status", "accepted");
  expect(await send("seat.shadow", selection)).toHaveProperty("status", "accepted");
}
beforeEach(async () => {
  serial = 0;
  day = 0;
  dir = mkdtempSync(join(tmpdir(), "seat-"));
  kernel = openKernel(join(dir, "space.db"), [facts], { clock: () => new Date(day * 86_400_000), spaceIdGenerator: () => "space", idGenerator: () => String(++serial) });
  kernel.bootstrap("owner");
  await send("intent.set", { id: "i", goal: "Measure", why: "Check", check: "Count", owner: "owner", whatWouldChange: "Evidence" });
  await send("identity.register", { id: "worker", kind: "agent" });
  await send("delegation.grant", { agent: "worker", principal: "owner", cap: [selection.task, "fact.other", "seat.activate"] });
});
afterEach(() => { kernel.space.close(); rmSync(dir, { recursive: true, force: true }); });

test("a manual seat stores its definition and only a person can perform its task", async () => {
  const result = await send("seat.create", definition);
  expect(result).toMatchObject({ status: "accepted", events: [expect.objectContaining({ type: "seat.created",
    stream: "seat:desk", data: { ...definition, minCases: 20, minAgreement: 0.95 } }), expect.anything()] });
  expect(await change(1, worker)).toHaveProperty("code", "task_restricted");
  expect(await change(1, person)).toHaveProperty("status", "accepted");
  expect(await activate()).toHaveProperty("code", "invalid_input");
  expect(await send("seat.create", { ...definition, id: "other" })).toHaveProperty("code", "invalid_input");
});
test("creation refuses live mode and invalid thresholds", async () => {
  for (const overrides of [{ tasks: [{ type: selection.task, mode: "live" }] }, { minCases: 0 }, { minCases: 1.5 },
    { minAgreement: -1 }, { minAgreement: 1.1 }, { holder: "absent" }, { budget: 0.5 }, { budget: -1 }]) {
    expect(await send("seat.create", { ...definition, ...overrides })).toHaveProperty("code", "invalid_input");
  }
  expect(kernel.space.streamVersion("seat:desk")).toBe(0);
});
test("shadow proposals are case-specific and only completed personal commands supply evidence", async () => {
  await shadow();
  expect(await change(1, worker)).toHaveProperty("code", "task_restricted");
  expect(await change(1, worker, "a")).toHaveProperty("status", "accepted");
  expect(await change(1, worker, "a")).toHaveProperty("code", "invalid_input");
  expect(await change(1, person, "other")).toHaveProperty("code", "invalid_input");
  expect(await change(-1, person, "a")).toHaveProperty("code", "refused_by_module");
  expect(kernel.space.streamVersion("fact:a")).toBe(0);
  expect(await change(2, person, "a")).toMatchObject({ status: "accepted", events: [expect.anything(), expect.objectContaining({
    type: "shadow.compared", data: { task: selection.task, caseId: "a", matched: false,
      differences: { input: { proposed: 1, actual: 2 } }, wrongBorder: true } })] });
  expect(await change(2, person, "a")).toHaveProperty("code", "invalid_input");
  await send("delegation.revoke", { agent: "worker", principal: "owner" });
  expect(await change(1, worker, "b")).toHaveProperty("code", "not_delegated");
});
test("default activation needs twenty compared cases and at least 95 percent agreement", async () => {
  await shadow({ tasks: [{ type: "fact.other", mode: "shadow" }, ...definition.tasks] });
  const promote = () => send("seat.activate", { ...selection, task: "fact.other" });
  for (let i = 1; i <= 20; i++) {
    await send("fact.other", "fact:a", worker, String(i), "fact.other");
    await send("fact.other", i === 1 ? "fact:b" : "fact:a", person, String(i), "fact.other");
    if (i === 19) expect(await promote()).toHaveProperty("code", "insufficient_evidence");
  }
  expect(await send("seat.activate", selection, worker)).toHaveProperty("code", "outside_role");
  expect(await promote()).toHaveProperty("status", "accepted");
  expect(await send("fact.other", "fact:a", worker)).toHaveProperty("status", "accepted");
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

test("open and explicitly closed proposals both count against agreement", async () => {
  await shadow({ minCases: 1, minAgreement: 1 });
  await change(1, worker, "matched");
  await change(1, person, "matched");
  await change(2, worker, "ignored");
  await change(2, person);
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  const close = { ...selection, caseId: "ignored", reason: "Not performed" };
  expect(await send("seat.close", close)).toMatchObject({ events: [{ type: "shadow.closed", data: close }] });
  expect(await change(2, person, "ignored")).toHaveProperty("code", "invalid_input");
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
});

test("an explicitly closed border proposal blocks activation until a new window", async () => {
  await shadow({ minCases: 1, minAgreement: 0 });
  await change(12, worker, "border");
  expect(await send("seat.close", { ...selection, caseId: "border", reason: "Declined" })).toHaveProperty("status", "accepted");
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  expect(await send("seat.shadow", selection)).toMatchObject({ events: [{ type: "seat.shadowed" }] });
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  await change(1, worker, "new");
  await change(1, person, "new");
  expect(await activate()).toHaveProperty("status", "accepted");
});

test("changing any seat intent discards both open and matched evidence", async () => {
  const intent = { id: "other", goal: "Review", why: "Check", check: "Count", owner: "owner", whatWouldChange: "Evidence" };
  await send("intent.set", intent);
  await shadow({ minCases: 1, minAgreement: 0.5, intents: ["i", "other"] });
  await change(1, worker, "done");
  await change(1, person, "done");
  await change(2, worker, "open");
  await send("intent.change", { ...intent, goal: "Recheck" });
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  expect(await change(2, person, "open")).toHaveProperty("code", "invalid_input");
});

test("an intent change never erases a wrong border proposal; only a person's seat.shadow does", async () => {
  await send("delegation.grant", { agent: "worker", principal: "owner", cap: [selection.task, "seat.activate", "intent.change"] });
  await shadow({ minCases: 1, minAgreement: 0 });
  expect(await change(12, worker, "border")).toHaveProperty("status", "accepted");
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  // The worker edits the seat's intent itself, with the same content and with new content.
  const intent = { id: "i", goal: "Measure", why: "Check", check: "Count", owner: "owner", whatWouldChange: "Evidence" };
  for (const goal of ["Measure", "Measure again"]) {
    expect(await send("intent.change", { ...intent, goal }, worker)).toHaveProperty("status", "accepted");
  }
  await change(1, worker, "after");
  await change(1, person, "after");
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  expect(await send("seat.shadow", selection)).toHaveProperty("status", "accepted");
  await change(1, worker, "fresh");
  await change(1, person, "fresh");
  expect(await activate()).toHaveProperty("status", "accepted");
});

test("an agent's intent edit cannot restart the agreement count", async () => {
  await send("delegation.grant", { agent: "worker", principal: "owner", cap: ["fact.other", selection.task, "seat.activate", "intent.change"] });
  await shadow({ minCases: 2, minAgreement: 0.6, tasks: [{ type: "fact.other", mode: "shadow" }, ...definition.tasks] });
  const sample = (value: number, actor: Command["actor"], id: string) => send("fact.other", "fact:" + value, actor, id, "fact.other");
  const promote = () => send("seat.activate", { ...selection, task: "fact.other" });
  for (const caseId of ["x", "y", "z"]) {
    await sample(1, worker, caseId);
    await sample(2, person, caseId);
  }
  const intent = { id: "i", goal: "Measure", why: "Check", check: "Count", owner: "owner", whatWouldChange: "Evidence" };
  expect(await send("intent.change", intent, worker)).toHaveProperty("status", "accepted");
  for (const caseId of ["a", "b"]) {
    await sample(1, worker, caseId);
    await sample(1, person, caseId);
  }
  expect(await promote()).toHaveProperty("code", "insufficient_evidence");
  // A person's edit does restart it.
  expect(await send("intent.change", { ...intent, goal: "Measure again" })).toHaveProperty("status", "accepted");
  for (const caseId of ["c", "d"]) {
    await sample(1, worker, caseId);
    await sample(1, person, caseId);
  }
  expect(await promote()).toHaveProperty("status", "accepted");
});

test("a historical comparison cannot supply a match for a different window", async () => {
  await shadow({ minCases: 1 });
  await change(1, worker, "old");
  await send("intent.change", { id: "i", goal: "Recheck", why: "Check", check: "Count", owner: "owner", whatWouldChange: "Evidence" });
  // Older kernels allowed a person to compare a proposal from before the edit.
  kernel.space.append({ stream: "seat:desk", type: "shadow.compared", v: 1, actor: person, principal: null,
    intent: { id: "i", v: 2 }, command: "historical", data: { task: selection.task, caseId: "old", matched: true,
      wrongBorder: false, differences: {} } }, {});
  await change(1, worker, "ignored");
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
});

test("only the live holder can act directly, and shadow case ids cannot run live", async () => {
  const other = { id: "other", kind: "agent" } as const;
  await send("identity.register", other);
  await send("delegation.grant", { agent: other.id, principal: person.id, cap: [selection.task] });
  await send("seat.create", { ...definition, minCases: 1 });
  expect(await change(1, other)).toHaveProperty("code", "task_restricted");
  await send("seat.shadow", selection);
  expect(await change(1, other)).toHaveProperty("code", "task_restricted");
  expect(await change(1, other, "a")).toMatchObject({ code: "task_restricted", message: "Wrong task holder." });
  expect(await send("fact.other", "fact:a", worker, "a")).toHaveProperty("message", "Wrong task holder.");
  await change(1, worker, "a");
  expect(await send("fact.other", "fact:a", person, "a")).toHaveProperty("code", "invalid_input");
  expect(await change(1, person, "a")).toHaveProperty("status", "accepted");
  await activate();
  expect(await change(1, other)).toHaveProperty("code", "task_restricted");
  expect(await change(1, worker, "a")).toHaveProperty("message", "This case already has a proposal.");
});

test("daily usage survives mode changes and retries and resets at midnight UTC", async () => {
  await shadow({ budget: 1, minCases: 1 });
  await change(1, worker, "one");
  expect(await change(1, worker, "two")).toHaveProperty("code", "budget_exhausted");
  await change(1, person, "one");
  await activate();
  expect(await change(1, worker)).toHaveProperty("code", "budget_exhausted");
  day++;
  const live = { id: "live", type: selection.task, input: 1, actor: worker, principal: person.id, expects: {}, intent: { id: "i" } };
  expect(await kernel.intake(live)).toHaveProperty("status", "accepted");
  expect(await kernel.intake(live)).toHaveProperty("status", "accepted");
  expect(await change(1, worker)).toHaveProperty("code", "budget_exhausted");
  expect(kernel.space.eventsOfType("seat.used")).toHaveLength(1);
  day = -1;
  expect(await change(1, worker)).toHaveProperty("code", "budget_exhausted");
  expect(seatUsage(kernel.space)).toEqual([{ id: "desk", budget: 1, used: 1, period: "1970-01-02" }]);
});

test("tasks share a daily budget and zero admits no proposals", async () => {
  const tasks = [selection.task, "fact.other"].map(type => ({ type, mode: "shadow" }));
  await shadow({ budget: 1, tasks });
  await change(1, worker, "first");
  const request = { id: "second", type: "fact.other", input: "fact:b", actor: worker, principal: person.id,
    expects: {}, intent: { id: "i" }, task: { seat: "desk", type: "fact.other", caseId: "second" } };
  expect(await kernel.intake(request)).toHaveProperty("code", "budget_exhausted");
  const other = { id: "other", kind: "agent" } as const;
  await send("identity.register", other);
  await send("delegation.grant", { agent: other.id, principal: person.id, cap: ["fact.other"] });
  await send("seat.create", { ...definition, id: "other", holder: other.id, budget: 0, tasks });
  expect(await kernel.intake({ ...request, id: "zero", actor: other, task: { ...request.task, seat: "other" } }))
    .toHaveProperty("code", "budget_exhausted");
  expect(seatUsage(kernel.space).map(s => s.used)).toEqual([1, 0]);
});

test("a deadline on a non-held alternative does not count against agreement", async () => {
  await shadow({ tasks: [{ type: selection.task, alternatives: ["fact.other"], mode: "shadow" }], minCases: 1 });
  const proposed = { id: "offer", actor: worker, principal: person.id, type: "fact.other", input: "fact:b",
    task: { seat: "desk", type: selection.task, caseId: "offer" }, expects: {}, intent: { id: "i" },
    expiresAt: "1970-01-02T00:00:00.000Z" };
  expect(await kernel.intake(proposed)).toHaveProperty("status", "accepted");
  const actual = { ...proposed, id: "perform", actor: person, principal: null, expiresAt: "1970-01-03T00:00:00.000Z" };
  expect(await kernel.intake(actual)).toMatchObject({ events: [expect.anything(), { data: { matched: true, differences: {} } }] });
  expect(await activate()).toHaveProperty("status", "accepted");
});

test("a deadline still counts when only the proposal needed approval", async () => {
  await shadow({ minCases: 1, minAgreement: 0 });
  const proposal = { id: "offer", actor: worker, principal: person.id, type: selection.task, input: 10,
    task: { seat: "desk", type: selection.task, caseId: "case" }, expects: {}, intent: { id: "i" },
    expiresAt: "1970-01-02T00:00:00.000Z" };
  expect(await kernel.intake(proposal)).toMatchObject({ events: [{ data: { proposal: { wouldHold: true } } }] });
  expect(await send("fact.other", "fact:b", worker)).toHaveProperty("status", "accepted");
  expect(await change(10, person, "case")).toMatchObject({ events: [expect.anything(), { data: {
    matched: false, wrongBorder: true, differences: { expiresAt: { proposed: proposal.expiresAt, actual: null } } } }] });
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
});

test("an unused border alternative makes an open primary proposal a border", async () => {
  const task = "fact.other";
  await send("seat.create", { ...definition, tasks: [{ type: task, alternatives: [selection.task], mode: "shadow" }],
    minCases: 1, minAgreement: 0 });
  expect(await send(task, "fact:a", worker, "open", task)).toMatchObject({ events: [{ data: { border: true } }] });
  expect(await send("seat.activate", { ...selection, task })).toHaveProperty("code", "insufficient_evidence");
});

test("a conditional alternative requires full agreement even for immediate actions", async () => {
  const task = "fact.other";
  await send("seat.create", { ...definition, tasks: [{ type: task, alternatives: [selection.task], mode: "shadow" }],
    minCases: 1, minAgreement: 0 });
  await send(task, "fact:a", worker, "case", task);
  expect(await send(task, "fact:b", person, "case", task)).toHaveProperty("status", "accepted");
  expect(await send("seat.activate", { ...selection, task })).toHaveProperty("code", "insufficient_evidence");
});

test("a refused non-border proposal earns no match when its input later succeeds", async () => {
  const task = "fact.plain";
  await send("delegation.grant", { agent: worker.id, principal: person.id, cap: [task] });
  await send("seat.create", { ...definition, tasks: [{ type: task, mode: "shadow" }], minCases: 1, minAgreement: 1 });
  expect(await send(task, 1, worker, "case", task)).toMatchObject({ events: [{ data: { border: false, proposal: { refused: true } } }] });
  await change(1, person);
  expect(await send(task, 1, person, "case", task)).toMatchObject({ events: [expect.anything(), { data: {
    matched: false, wrongBorder: false, differences: { outcome: { proposed: "refused", actual: "executed" } } } }] });
  expect(await send("seat.activate", { ...selection, task })).toHaveProperty("code", "insufficient_evidence");
});

test("stream ownership also checks other routes and retries before a hold", async () => {
  const other = { id: "other", kind: "code" } as const;
  await send("identity.register", other);
  await send("delegation.grant", { agent: other.id, principal: person.id, cap: ["fact.change"] });
  expect(await send("seat.create", { ...definition, tasks: [{ type: "fact.other", mode: "manual", streams: ["fact:a"] }] })).toHaveProperty("status", "accepted");
  for (const mode of ["manual", "shadow"]) {
    if (mode === "shadow") await send("seat.shadow", { id: "desk", task: "fact.other" });
    for (const input of [1, 11]) {
      const command = { id: "retry-" + input, actor: other, principal: person.id, type: "fact.change", input, expects: {}, intent: { id: "i" } };
      expect(await kernel.intake(command)).toHaveProperty("code", "task_restricted");
    }
  }
  expect(kernel.space.streamVersion("fact:a")).toBe(0);
  expect(kernel.space.eventsOfType("gate.held")).toHaveLength(0);
  expect(await change(1, person)).toHaveProperty("status", "accepted");
});

test("alternative commands share the original task's cases and evidence", async () => {
  await shadow({ tasks: [{ type: selection.task, mode: "shadow", alternatives: ["fact.other"] }], minCases: 1 });
  expect(await send("fact.other", "fact:a", worker)).toHaveProperty("code", "task_restricted");
  expect(await send("fact.other", "fact:a", worker, "case")).toHaveProperty("status", "accepted");
  expect(await change(1, worker, "case")).toHaveProperty("code", "invalid_input");
  expect(await change(1, person, "case")).toMatchObject({ events: [expect.anything(), { data: { matched: false,
    differences: { type: { proposed: "fact.other", actual: selection.task } } } }] });
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  await send("seat.shadow", selection);
  await send("fact.other", "fact:a", worker, "next");
  await send("fact.other", "fact:a", person, "next");
  expect(await activate()).toHaveProperty("status", "accepted");
  expect(await send("fact.other", "fact:a", worker, "case")).toHaveProperty("code", "invalid_input");
  expect(await send("fact.other", "fact:a", worker)).toHaveProperty("status", "accepted");
});

test("modules cannot append to seat or binding streams", () => {
  for (const stream of ["seat:desk", "seat-binding:desk"]) {
    expect(() => send("fact.other", stream)).toThrow("Reserved kernel stream");
    expect(kernel.space.streamVersion(stream)).toBe(0);
  }
});

test("families cover new streams in every mode, including retries by another writer", async () => {
  const other = { id: "other", kind: "agent" } as const;
  await send("identity.register", other);
  await send("delegation.grant", { agent: other.id, principal: person.id, cap: ["fact.other"] });
  expect(await send("seat.create", { ...definition, minCases: 1,
    tasks: [{ type: selection.task, mode: "manual", streamPrefixes: ["fact:"] }] })).toHaveProperty("status", "accepted");
  const retry = { id: "retry", type: "fact.other", input: "fact:one", actor: other, principal: person.id,
    expects: {}, intent: { id: "i" } };
  for (const mode of ["manual", "shadow", "live"]) {
    if (mode === "shadow") await send("seat.shadow", selection);
    if (mode === "live") {
      await change(1, worker, "sample");
      await change(1, person, "sample");
      expect(await activate()).toHaveProperty("status", "accepted");
      expect(await change(1, worker)).toHaveProperty("status", "accepted");
    }
    expect(await kernel.intake(retry)).toHaveProperty("code", "task_restricted");
    expect(await send("fact.other", "fact:" + mode, other)).toHaveProperty("code", "task_restricted");
    expect(await send("fact.other", "fact:" + mode, worker)).toHaveProperty("code", "task_restricted");
    expect(await send("fact.other", "fact:" + mode, person)).toHaveProperty("status", "accepted");
  }
  expect(await send("fact.other", "facts:one", other)).toHaveProperty("status", "accepted");
});

test("creation refuses invalid prefixes and overlapping claims in either order", async () => {
  const create = (id: string, holder: string, claim: object) => send("seat.create", { ...definition, id, holder,
    tasks: [{ type: selection.task, mode: "manual", ...claim }] });
  for (const prefix of ["", ":", "fact", "gate:"]) {
    expect(await create("invalid", "worker", { streamPrefixes: [prefix] })).toHaveProperty("code", "invalid_input");
  }
  expect(await create("invalid", "worker", { streams: ["fact:a"], streamPrefixes: ["fact:"] })).toHaveProperty("code", "invalid_input");
  expect(await create("first", "worker", { streams: ["log:a"], streamPrefixes: ["fact:x:"] })).toHaveProperty("status", "accepted");
  for (const claim of [{ streamPrefixes: ["log:"] }, { streams: ["log:a"] }, { streams: ["fact:x:b"] },
    { streamPrefixes: ["fact:"] }, { streamPrefixes: ["fact:x:y:"] }, { streamPrefixes: ["fact:x:"] }]) {
    expect(await create("second", "owner", claim)).toHaveProperty("code", "invalid_input");
  }
  expect(await create("second", "owner", { streamPrefixes: ["fact:y:"] })).toHaveProperty("status", "accepted");
});

test("an alternative for a task with a border rule needs an exact personal match", async () => {
  await shadow({ tasks: [{ type: selection.task, alternatives: ["fact.other"], mode: "shadow" }], minCases: 1, minAgreement: 0 });
  await send("fact.other", "fact:b", worker, "case");
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  expect(await change(11, person, "case")).toHaveProperty("status", "held");
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  expect(await change(1, person, "case")).toMatchObject({ events: [expect.anything(), { data: { matched: false, wrongBorder: true } }] });
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
});

test("a refused border stays unmatched even if the same input later succeeds", async () => {
  await shadow({ minCases: 1, minAgreement: 0 });
  expect(await change(-1, worker, "refused")).toMatchObject({ events: [{ data: { border: true } }] });
  expect(kernel.space.streamVersion("fact:a")).toBe(0);
  await change(1, person);
  expect(await change(-1, person, "refused")).toMatchObject({ events: [expect.anything(), { data: { matched: false, wrongBorder: true } }] });
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  await send("seat.shadow", selection);
  await change(1, worker, "fresh");
  await change(1, person, "fresh");
  expect(await activate()).toHaveProperty("status", "accepted");
});

test.each(["fact.other", "fact.change"])("a conditional route counts as a border under task %s", async type => {
  await send("seat.create", { ...definition, tasks: [{ type, alternatives: [type === "fact.change" ? "fact.other" : "fact.change"], mode: "shadow" }] });
  const proposal = { id: "sample", type: "fact.change", input: 1, actor: worker, principal: person.id,
    expects: {}, intent: { id: "i" }, task: { seat: "desk", type, caseId: "sample" } };
  expect(await kernel.intake(proposal)).toMatchObject({ events: [{ data: { border: true } }] });
});

test("a person can narrow or release current claims without resetting evidence or bindings", async () => {
  await shadow({ minCases: 1, minAgreement: 0, tasks: [{ type: selection.task, mode: "shadow", streamPrefixes: ["fact:"] }] });
  await change(-1, worker, "blocked");
  const narrow = (streams: string[], streamPrefixes: string[], actor: Command["actor"] = person) =>
    send("seat.narrow", { ...selection, streams, streamPrefixes }, actor);
  await send("delegation.grant", { agent: worker.id, principal: person.id, cap: ["seat.narrow", "fact.other", selection.task] });
  expect(await narrow([], [], worker)).toHaveProperty("code", "outside_role");
  for (const [streams, prefixes] of [[["fact:a"], ["fact:"]], [[], ["fact"]], [["other"], []]]) {
    expect(await narrow(streams, prefixes)).toHaveProperty("code", "invalid_input");
  }
  expect(await narrow(["fact:a:"], ["fact:b:"])).toMatchObject({ events: [{ type: "seat.narrowed",
    data: { ...selection, streams: ["fact:a:"], streamPrefixes: ["fact:b:"] } }] });
  expect(await narrow([], ["fact:a:"])).toHaveProperty("code", "invalid_input");
  expect(await send("fact.other", "fact:b:one", worker)).toHaveProperty("code", "task_restricted");
  expect(await send("fact.other", "fact:c", worker)).toHaveProperty("status", "accepted");
  const take = (stream: string) => send("seat.create", { ...definition, id: "second", holder: person.id,
    tasks: [{ type: selection.task, mode: "manual", streams: [stream] }] });
  expect(await take("fact:a:")).toHaveProperty("code", "invalid_input");
  expect(await narrow([], [])).toHaveProperty("status", "accepted");
  expect(await narrow(["fact:c"], [])).toHaveProperty("code", "invalid_input");
  expect(await take("fact:a:")).toHaveProperty("status", "accepted");
  expect(await send("fact.other", "fact:a:", worker)).toHaveProperty("code", "task_restricted");
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  expect(await change(1, worker)).toHaveProperty("code", "task_restricted");
});

test("a report-activated seat refuses uncovered live borders", async () => {
  await shadow({ activation: "report", uncovered: "refuse" });
  expect(await activate()).toHaveProperty("code", "insufficient_evidence");
  const report = { address: "report:first", sha256: "a".repeat(64) };
  expect(await send("seat.activate", { ...selection, report }, worker)).toHaveProperty("code", "outside_role");
  expect(await send("seat.activate", { ...selection, report: { ...report, sha256: "bad" } })).toHaveProperty("code", "invalid_input");
  expect(await send("seat.activate", { ...selection, report })).toHaveProperty("status", "accepted");
  expect(await change(11, worker)).toHaveProperty("code", "outside_mandate");
});

test("signed scope, version, UTC limits and revocation govern releases", async () => {
  const { personKey } = await import("../sim/keys");
  const key = personKey(1, "owner");
  const mandate = { id: "m", version: 1, seat: "desk", intents: ["i"], expiresAt: "1970-01-03T00:00:00.000Z",
    grants: [{ type: selection.task, conditions: [{ path: [], op: "lte", value: 13 }], count: 2, sum: { path: [], max: 24 } }] };
  const grant = (space = "space", content = mandate) => ({ mandate: content, ...key.mandate(space, content) });
  await shadow({ activation: "report" });
  await send("seat.activate", { ...selection, report: { address: "report:a", sha256: "a".repeat(64) } });
  await send("identity.registerkey", key.registration);
  const hold = { id: "pending", type: selection.task, actor: worker, principal: person.id, input: 11, expects: {}, intent: { id: "i" } };
  expect(await kernel.intake(hold)).toHaveProperty("status", "held");
  const altered = { ...grant(), mandate: { ...mandate, grants: [{ ...mandate.grants[0], count: 99 }] } };
  expect(await send("mandate.grant", altered)).toHaveProperty("code", "approval_invalid");
  for (const g of [{ ...mandate.grants[0], count: -1 }, { ...mandate.grants[0], sum: { path: [], max: 0.5 } }]) {
    expect(await send("mandate.grant", grant("space", { ...mandate, grants: [g] }))).toHaveProperty("code", "invalid_input");
  }
  expect(await send("mandate.grant", grant("another"))).toHaveProperty("code", "approval_invalid");
  await send("delegation.grant", { agent: "worker", principal: "owner", cap: [selection.task, "mandate.grant", "mandate.revoke"] });
  expect(await send("mandate.grant", grant(), worker)).toHaveProperty("code", "outside_role");
  expect(await send("mandate.grant", grant())).toHaveProperty("status", "accepted");
  expect(await send("mandate.grant", grant())).toHaveProperty("code", "stale");
  expect(await kernel.intake(hold)).toHaveProperty("status", "held");
  expect(await change(14, worker)).toHaveProperty("status", "held");
  const route = facts.routes.get(selection.task)!;
  const original = route.run;
  try {
    route.run = (space, command, approved) => approved ? { refusal: "Closed at release." } : original(space, command);
    expect(await change(11, worker)).toHaveProperty("code", "refused_by_module");
    expect(kernel.space.eventsOfType("gate.released")).toHaveLength(0);
  } finally { route.run = original; }
  const attempt = { ...hold, input: 12, id: "covered" };
  const allowed = await kernel.intake(attempt);
  expect(allowed).toMatchObject({ status: "accepted", events: [expect.objectContaining({ type: "gate.released", data:
    expect.objectContaining({ id: "m", version: 1, amount: 12 }) }), expect.objectContaining({ type: "fact.changed" }), expect.objectContaining({ type: "seat.used" })] });
  expect(await kernel.intake(attempt)).toEqual(allowed);
  const { mandateUsage } = await import("./index");
  expect(mandateUsage(kernel.space)).toMatchObject([{ count: 1, sum: 12 }]);
  expect(await change(13, worker)).toHaveProperty("status", "held");
  expect(await change(12, worker)).toHaveProperty("status", "accepted");
  expect(await change(11, worker)).toHaveProperty("status", "held");
  day++;
  expect(await change(11, worker)).toHaveProperty("status", "accepted");
  expect(await send("mandate.revoke", { id: "m", version: 1 }, worker)).toHaveProperty("code", "outside_role");
  expect(await send("mandate.revoke", { id: "m", version: 1 })).toHaveProperty("status", "accepted");
  expect(await change(11, worker)).toHaveProperty("status", "held");
  expect(await send("mandate.grant", grant())).toHaveProperty("code", "stale");
  expect(await send("mandate.grant", grant("space", { ...mandate, version: 2 }))).toHaveProperty("status", "accepted");
  await send("identity.register", { id: "backup", kind: "person" });
  await send("identity.assign", { id: "backup", roles: ["owner"] });
  await send("role.set", { id: "limited", permits: [selection.task] });
  await send("identity.assign", { id: "owner", roles: ["limited"] });
  expect(await change(11, worker)).toHaveProperty("status", "held");
  await send("identity.assign", { id: "owner", roles: ["owner"] }, { id: "backup", kind: "person" });
  day++;
  expect(await change(11, worker)).toHaveProperty("status", "held");
  day--;
  expect(await send("mandate.grant", grant("space", { ...mandate, version: 3, expiresAt: "1970-01-06T00:00:00.000Z" }))).toHaveProperty("status", "accepted");
  await send("delegation.grant", { agent: "worker", principal: "owner", cap: [selection.task] });
  expect(await change(11, worker)).toHaveProperty("status", "held");
  expect(await send("mandate.grant", grant("space", { ...mandate, version: 4, expiresAt: "1970-01-06T00:00:00.000Z" }))).toHaveProperty("status", "accepted");
  expect(await change(11, worker)).toHaveProperty("status", "accepted");
  await send("identity.revokekey", { id: "owner", device: key.registration.device });
  await send("identity.registerkey", key.registration);
  expect(await change(11, worker)).toHaveProperty("status", "held");
  await send("intent.retire", { id: "i" });
  expect(await change(11, worker)).toHaveProperty("code", "intent_inactive");
});

test("a new version shares the day's limits, and any permitted person can revoke", async () => {
  const { personKey } = await import("../sim/keys");
  const key = personKey(1, "owner");
  const mandate = { id: "m", version: 1, seat: "desk", intents: ["i"], expiresAt: "1970-01-03T00:00:00.000Z",
    grants: [{ type: selection.task, conditions: [{ path: [], op: "lte", value: 13 }], count: 1 }] };
  const grant = (content = mandate) => ({ mandate: content, ...key.mandate("space", content) });
  await shadow({ activation: "report" });
  await send("seat.activate", { ...selection, report: { address: "report:a", sha256: "a".repeat(64) } });
  await send("identity.registerkey", key.registration);
  expect(await send("mandate.grant", grant())).toHaveProperty("status", "accepted");
  expect(await change(11, worker)).toHaveProperty("status", "accepted");
  expect(await change(11, worker)).toHaveProperty("status", "held");
  expect(await send("mandate.grant", grant({ ...mandate, version: 2 }))).toHaveProperty("status", "accepted");
  expect(await change(11, worker)).toHaveProperty("status", "held");
  const { mandateUsage } = await import("./index");
  expect(mandateUsage(kernel.space)).toMatchObject([{ id: "m", version: 2, count: 1 }]);
  expect(await send("mandate.grant", grant({ ...mandate, version: 3, grants: [{ ...mandate.grants[0], count: 2 }] }))).toHaveProperty("status", "accepted");
  expect(await change(11, worker)).toHaveProperty("status", "accepted");
  await send("identity.register", { id: "backup", kind: "person" });
  await send("identity.assign", { id: "backup", roles: ["owner"] });
  const backup = { id: "backup", kind: "person" } as const;
  expect(await send("mandate.grant", { mandate: { ...mandate, version: 4 }, ...key.mandate("space", { ...mandate, version: 4 }) }, backup))
    .toHaveProperty("code", "outside_role");
  expect(mandateUsage(kernel.space)).toMatchObject([{ id: "m", version: 3, revoked: false, count: 2 }]);
  expect(await send("mandate.revoke", { id: "m", version: 3 }, backup)).toHaveProperty("status", "accepted");
  expect(mandateUsage(kernel.space)).toMatchObject([{ id: "m", version: 3, revoked: true }]);
  day++;
  expect(await change(11, worker)).toHaveProperty("status", "held");
});

test("seatless routes refuse primary and alternative bindings and bypass historical claims", async () => {
  // Install the old seat before upgrading the route declaration.
  expect(await send("seat.create", { ...definition, tasks: [{ type: "fact.other", mode: "shadow", streams: ["fact:a"] }] })).toHaveProperty("status", "accepted");
  const route = facts.routes.get("fact.other")!;
  route.seatless = true;
  try {
    for (const task of [{ type: "fact.other" }, { type: selection.task, alternatives: ["fact.other"] }]) {
      expect(await send("seat.create", { ...definition, id: "new", holder: person.id, tasks: [{ ...task, mode: "manual" }] }))
        .toMatchObject({ code: "invalid_input", message: expect.stringContaining("fact.other") });
    }
    expect(await send("fact.other", "fact:a", worker)).toMatchObject({ status: "accepted" });
    await send("delegation.revoke", { agent: worker.id, principal: person.id });
    expect(await send("fact.other", "fact:a", worker)).toHaveProperty("code", "not_delegated");
  } finally {
    delete route.seatless;
  }
});

test("a command cannot be both seatless and a border", async () => {
  const { defineModule } = await import("./index");
  expect(() => defineModule({ name: "mixed", projections: {}, events: {},
    commands: { "mixed.send": { schema: { type: "number" }, seatless: true, border: true, decide: () => ({ events: [] }) } } }))
    .toThrow("cannot be both seatless and a border");
});
