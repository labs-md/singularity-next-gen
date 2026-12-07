import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKernel, rebuild, type Command } from "@singularity/kernel";
import { crm, knowledge, readPage, work } from "./index";

let dir: string;
let kernel: ReturnType<typeof openKernel>;
let seq: number;
const owner = { kind: "person", id: "owner" } as const;
const agent = { kind: "agent", id: "worker" } as const;

function send(type: string, input: unknown, changes: Partial<Command> = {}) {
  return kernel.intake({ id: "command-" + ++seq, type, input, actor: owner, principal: null,
    intent: { id: "goal" }, expects: {}, ...changes });
}
async function accept(type: string, input: unknown, changes?: Partial<Command>) {
  const result = await send(type, input, changes);
  expect(result.status).toBe("accepted");
}
async function refuse(type: string, input: unknown, changes?: Partial<Command>) {
  const before = kernel.space.read().length;
  expect((await send(type, input, changes)).status).toBe("refused");
  expect(kernel.space.read()).toHaveLength(before);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "modules-"));
  seq = 0;
  kernel = openKernel(join(dir, "space.db"), [work, knowledge, crm], {
    clock: () => new Date(0), idGenerator: () => "event-" + ++seq,
  });
  kernel.bootstrap(owner.id);
  await accept("intent.set", { id: "goal", goal: "Finish work", why: "Deliver",
    check: "Review proof", owner: owner.id, whatWouldChange: "New evidence" }, { intent: null });
  await accept("identity.register", { id: agent.id, kind: agent.kind });
});
afterEach(() => {
  kernel.space.close();
  rmSync(dir, { recursive: true, force: true });
});

test("records parties, message values and deal stages at each version", async () => {
  const party = { id: "customer", name: "Customer", kind: "person" };
  const conversation = { id: "inquiry", party: party.id };
  const message = { id: conversation.id, text: "See previous message", values: { guests: 12, options: ["morning"] } };
  const deal = { id: "order", party: party.id, stage: "inquiry" };
  await refuse("conversation.open", conversation);
  await refuse("deal.open", deal);
  await refuse("conversation.record", message);
  await refuse("deal.stage", { id: deal.id, stage: "won" });
  await refuse("party.create", { ...party, kind: "unknown" });
  await refuse("party.create", { ...party, name: " " });
  await accept("party.create", party);
  await refuse("party.create", party);
  const organization = { ...party, id: "supplier", kind: "organization" };
  await accept("party.create", organization);
  expect([...rebuild(kernel.space, crm.projections.parties).values()]).toEqual([party, organization]);
  await accept("conversation.open", conversation);
  await refuse("conversation.open", conversation);
  await refuse("conversation.record", { ...message, values: [] });
  await refuse("conversation.record", { ...message, text: "" });
  await accept("conversation.record", message);
  await accept("conversation.record", { ...message, values: { guests: 8 } });
  expect(rebuild(kernel.space, crm.projections.conversations).get(conversation.id)).toEqual({
    ...conversation, messages: [
      { text: message.text, values: message.values }, { text: message.text, values: { guests: 8 } },
    ],
  });
  await refuse("deal.open", { ...deal, stage: "" });
  await accept("deal.open", deal);
  const throughSeq = kernel.space.read().at(-1)!.seq;
  await refuse("deal.open", deal);
  await refuse("deal.stage", { id: deal.id, stage: "" });
  await accept("deal.stage", { id: deal.id, stage: "won" });
  expect(rebuild(kernel.space, crm.projections.deals, { throughSeq }).get(deal.id)).toEqual(deal);
  expect(rebuild(kernel.space, crm.projections.deals).get(deal.id)).toEqual({ ...deal, stage: "won" });
});

const task = { id: "review", definitionOfDone: "Publish review notes" };
const assignment = { id: "first", task: task.id, assignee: owner.id };
const id = { id: assignment.id };

for (const assignee of [owner, agent]) {
  test("records the task, intent and proof for assignee kind " + assignee.kind, async () => {
    // An agent assignee acts for itself, under a delegation from a person.
    const as: Partial<Command> = assignee.kind === "agent" ? { actor: agent, principal: owner.id } : {};
    if (assignee.kind === "agent") await accept("delegation.grant", { agent: agent.id, principal: owner.id,
      cap: ["assignment.confirm", "assignment.start", "assignment.complete"] }, { intent: null });
    await accept("task.create", task);
    await accept("assignment.propose", { ...assignment, assignee: assignee.id });
    await accept("assignment.confirm", id, as);
    await accept("assignment.start", id, as);
    await refuse("assignment.complete", id, as);
    await refuse("assignment.complete", { ...id, proof: " " }, as);
    await accept("assignment.complete", { ...id, proof: "review-notes" }, as);
    expect(rebuild(kernel.space, work.projections.tasks).get(task.id)).toEqual({
      ...task, intent: { id: "goal", v: 1 }, proofs: ["review-notes"],
    });
    expect(rebuild(kernel.space, work.projections.assignments).get(id.id)).toEqual({
      ...assignment, assignee: assignee.id, state: "done", proof: "review-notes",
    });
    await refuse("assignment.cancel", id);
  });
}

test("refuses incomplete tasks and invalid assignments", async () => {
  await refuse("task.create", { ...task, definitionOfDone: "  " });
  await refuse("task.create", task, { intent: null });
  await refuse("assignment.propose", assignment);
  await accept("task.create", task);
  await refuse("task.create", task);
  await refuse("assignment.propose", { ...assignment, assignee: "missing" });
  await accept("identity.deactivate", { id: agent.id });
  await refuse("assignment.propose", { ...assignment, assignee: agent.id });
  await refuse("assignment.confirm", id);
  await accept("assignment.propose", assignment);
  await refuse("assignment.propose", assignment);
  await refuse("assignment.start", id);
  await refuse("assignment.complete", { ...id, proof: "early" });
  await accept("assignment.reject", id);
  expect(rebuild(kernel.space, work.projections.assignments).get(id.id)?.state).toBe("rejected");
  await refuse("assignment.confirm", id);
});

for (const steps of [[], ["confirm"], ["confirm", "start"]]) {
  test("cancels an assignment after " + ["propose", ...steps].join(", "), async () => {
    await accept("task.create", task);
    await accept("assignment.propose", assignment);
    for (const step of steps) await accept("assignment." + step, id);
    if (steps.length) await refuse("assignment.reject", id);
    await accept("assignment.cancel", id);
    expect(rebuild(kernel.space, work.projections.assignments).get(id.id)?.state).toBe("cancelled");
    await refuse("assignment.start", id);
    await refuse("assignment.confirm", id);
  });
}

const page = { id: "guide", title: "Review guide", body: "Draft", readRoles: ["owner"] };
const revised = { id: page.id, title: page.title, body: "Published" };
const linked = { id: page.id, target: "notes" };
test("replays revisions, links and permissions as of each event", async () => {
  await refuse("page.create", { ...page, title: " " });
  await refuse("page.revise", revised);
  await refuse("page.link", linked);
  await refuse("page.setpermissions", { id: page.id, readRoles: [] });
  await accept("page.create", page);
  const created = kernel.space.read().at(-1)!.seq;
  await refuse("page.create", page);
  await refuse("page.revise", { ...revised, title: " " });
  await accept("page.revise", revised);
  await refuse("page.link", linked);
  await accept("page.create", { ...page, id: linked.target, readRoles: [] });
  await accept("page.link", linked);
  await refuse("page.link", linked);
  const read = () => readPage(kernel.space, page.id, owner);
  expect(read()?.history).toEqual([
    { title: page.title, body: page.body, version: 1 },
    { title: revised.title, body: revised.body, version: 2 },
  ]);
  // Owners read every page and every link, whatever its read roles.
  expect(read()?.links).toEqual([linked.target]);
  await accept("page.setpermissions", { id: page.id, readRoles: [] });
  expect(read()?.links).toEqual([linked.target]);
  const historical = rebuild(kernel.space, knowledge.projections.pages, { throughSeq: created });
  expect(historical.get(page.id)).toEqual({ history: [{ title: page.title, body: page.body, version: 1 }],
    readRoles: ["owner"], links: [] });
});

test("reads use current roles, identity and delegation", async () => {
  const person = { kind: "person", id: "reader" } as const;
  await accept("role.set", { id: "reviewer", permits: ["page.read"] });
  await accept("identity.register", { ...person });
  await accept("page.create", { ...page, readRoles: ["reviewer"] });
  const read = () => readPage(kernel.space, page.id, person);
  expect(read()).toBeUndefined();
  await accept("identity.assign", { id: person.id, roles: ["reviewer"] });
  expect(read()?.history).toHaveLength(1);
  expect(readPage(kernel.space, page.id, person, owner.id)).toBeUndefined();
  expect(readPage(kernel.space, page.id, { ...agent, id: person.id })).toBeUndefined();
  await accept("role.set", { id: "reviewer", permits: ["page.read", "delegation.grant"] });
  const delegated = () => readPage(kernel.space, page.id, agent, person.id);
  expect(delegated()).toBeUndefined();
  await accept("delegation.grant", { agent: agent.id, principal: person.id, cap: ["page.read"] }, { actor: person });
  expect(delegated()?.history).toEqual(read()?.history);
  await accept("identity.assign", { id: person.id, roles: [] });
  expect(read()).toBeUndefined();
  expect(delegated()).toBeUndefined();
  await accept("identity.assign", { id: person.id, roles: ["reviewer"] });
  await accept("role.set", { id: "reviewer", permits: [] });
  expect(read()).toBeUndefined();
  await accept("role.set", { id: "reviewer", permits: ["page.read"] });
  await accept("identity.deactivate", { id: person.id });
  expect(read()).toBeUndefined();
  expect(delegated()).toBeUndefined();
});

test("only the assignee can confirm, reject, start or complete an assignment", async () => {
  const alice = { kind: "person", id: "alice" } as const;
  const bob = { kind: "person", id: "bob" } as const;
  await accept("role.set", { id: "staff", permits: ["assignment.confirm", "assignment.reject", "assignment.start",
    "assignment.complete", "assignment.cancel"] }, { intent: null });
  for (const person of [alice, bob]) {
    await accept("identity.register", { id: person.id, kind: "person" }, { intent: null });
    await accept("identity.assign", { id: person.id, roles: ["staff"] }, { intent: null });
  }
  await accept("task.create", task);
  await accept("assignment.propose", { ...assignment, assignee: alice.id });
  await refuse("assignment.confirm", id, { actor: bob });
  await refuse("assignment.reject", id, { actor: bob });
  await accept("assignment.confirm", id, { actor: alice });
  await refuse("assignment.start", id, { actor: bob });
  await accept("assignment.start", id, { actor: alice });
  await refuse("assignment.complete", { ...id, proof: "notes" }, { actor: bob });
  await refuse("assignment.complete", { ...id, proof: "notes" }, { actor: owner });
  // Cancelling is a management action, open to anyone whose roles permit it.
  await accept("assignment.cancel", id, { actor: bob });
});
