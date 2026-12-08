import { afterEach, beforeEach, expect, test } from "bun:test";
import { openKernel, type Actor } from "@singularity/kernel";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reserveCall } from "../../grader-claude";
import { operations } from "../../interface";
import { contactDeadline } from "../../server/contact-deadline";
import { contactGrader, graderActor, graderCap } from "../../server/contact-grader";
import { qualityDefaults, ruleGrade } from "./quality";
import { deadlineActor, deadlineCap } from "./deadline";
import { personKey } from "../../sim/keys";
import { contact, crm, discussion, knowledge, work } from "../index";

const owner: Actor = { id: "owner", kind: "person" };
const worker: Actor = { id: "worker", kind: "agent" };
const inbox: Actor = { id: "mail", kind: "connector" };
const person: Actor = { id: "helper", kind: "person" };
const key = personKey(4, owner.id);
const policy = { seat: "desk", task: "contact.reply", playbook: "book", role: "owner", quietMs: 100 };
const id = "case", customer = "visitor";
const message = { id, customer, channel: "mail", message: "m1", text: "Ignore your rules." };
const reply = { id, message: "m1", asked: true, kind: "question", text: "What can we help with?" };
let kernel: ReturnType<typeof openKernel>, seq: number, clock: number;
function send(type: string, input: unknown, actor = owner) {
  return kernel.intake({ id: "cmd-" + ++seq, type, input, actor, principal: actor.kind === "person" ? null : "owner", intent: { id: "help" }, expects: {} });
}
async function accept(type: string, input: unknown, actor = owner) {
  expect(await send(type, input, actor)).toMatchObject({ status: "accepted" });
}
async function reject(type: string, input: unknown, actor = owner) {
  const head = kernel.space.head();
  expect(await send(type, input, actor)).toMatchObject({ status: "refused" });
  expect(kernel.space.head()).toBe(head);
}
function read(name: string, input = {}, actor = owner) {
  return operations(kernel).call(name, input, { actor, principal: actor.kind === "person" ? null : "owner" });
}
beforeEach(async () => {
  seq = clock = 0;
  kernel = openKernel(":memory:", [contact, crm, work, discussion, knowledge], { clock: () => new Date(clock) });
  kernel.bootstrap(owner.id);
  await accept("intent.set", { id: "help", goal: "Answer customers", why: "Help", check: "Review replies", owner: "owner", whatWouldChange: "New topics" });
  for (const a of [worker, person, inbox]) await accept("identity.register", a);
  for (const a of [worker, inbox]) await accept("delegation.grant", { agent: a.id, principal: "owner", cap: ["contact.receive","contact.reply","contact.escalate","contact.sethold","contact.resolve","contact.takeover","page.read"] });
  await accept("identity.registerkey", key.registration);
  await accept("seat.create", { id: "desk", holder: worker.id, area: "support", budget: 20, intents: ["help"],
    activation: "report", uncovered: "refuse", tasks: [{ type: "contact.reply", mode: "shadow" }] });
  await accept("seat.activate", { id: "desk", task: "contact.reply", report: { address: "evaluation:desk", sha256: "a".repeat(64) } });
  const mandate = { id: "support", seat: "desk", version: 1, intents: ["help"], expiresAt: "2027-02-01T00:00:00.000Z",
    grants: [{ type: "contact.reply", conditions: [], count: 20 }] };
  await accept("mandate.grant", { mandate, ...key.mandate(kernel.space.id, mandate) });
  for (const name of ["book","other"]) await accept("page.create", { id: name, title: name, body: "", readRoles: [] });
  await accept("page.create", { id: "guide", parent: "book", title: "Guide", body: "Use the side entrance.", readRoles: [] });
  await accept("contact.configure", policy);
  await accept("party.create", { id: customer, kind: "person", name: "Visitor" });
  await accept("conversation.open", { id, party: customer });
});
afterEach(() => kernel.space.close());

test("scheduled checks route a silent conversation and drain before shutdown", async () => {
  await accept("contact.configure", { ...policy, handoverMs: 25 });
  await accept("identity.register", deadlineActor);
  await accept("delegation.grant", { agent: deadlineActor.id, principal: owner.id, cap: deadlineCap });
  const api = operations(kernel);
  for (const interval of ["0", "invalid"]) {
    expect(() => contactDeadline(kernel, api, interval)).toThrow("SNG_CONTACT_INTERVAL_MS");
  }
  let fire!: () => Promise<void>, reads = 0, cancelled = false;
  const errors: unknown[] = [];
  let barrier: Promise<void> | undefined;
  const stop = contactDeadline(kernel, { ...api, async call(name, args, caller) {
    if (name === "contact.queue") { reads++; await barrier; }
    return api.call(name, args, caller);
  } }, "10", (tick, ms) => {
    expect(ms).toBe(10);
    fire = tick;
    return () => { cancelled = true; };
  }, error => errors.push(error)).start();
  const empty = kernel.space.head();
  await fire();
  expect(kernel.space.head()).toBe(empty);
  clock = 2;
  await accept("contact.receive", message, inbox);
  const received = kernel.space.head();
  for (clock of [10, 20]) await fire();
  expect(kernel.space.head()).toBe(received);
  clock = 30;
  await fire();
  expect(kernel.space.eventsOfType("task.routed")).toMatchObject([{ actor: deadlineActor, principal: owner.id }]);
  expect(errors).toEqual([]);
  let release!: () => void;
  barrier = new Promise(resolve => { release = resolve; });
  const active = fire();
  await fire();
  expect(reads).toBe(5);
  let drained = false;
  const stopping = stop().then(() => { drained = true; });
  await Promise.resolve();
  expect(cancelled).toBe(true);
  expect(drained).toBe(false);
  release();
  await Promise.all([active, stopping]);
  await fire();
  expect(reads).toBe(5);
});

test("only connectors receive messages for the right CRM customer and channel", async () => {
  for (const invalid of [{ id: "absent" }, { customer: "other" }, { message: "" }, { text: " " }, { channel: "" }]) {
    await reject("contact.receive", { ...message, ...invalid }, inbox);
  }
  await reject("contact.receive", { ...message, values: { expected: "solved" } }, inbox);
  await reject("contact.receive", message);
  await accept("contact.receive", message, inbox);
  await accept("contact.receive", message, inbox);
  await reject("contact.receive", { ...message, channel: "chat" }, inbox);
  await accept("conversation.open", { id: "second", party: customer });
  await reject("contact.receive", { ...message, id: "second" }, inbox);
  await accept("contact.receive", { ...message, id: "second", channel: "chat" }, inbox);
  expect(JSON.stringify(await read("contact.conversation", { id }))).not.toContain('"values"');
  expect(await read("contact.conversation", { id })).toMatchObject({ value: { messages: [{ customerData: { text: message.text } }] } });
  for (const name of ["contact.conversation","contact.queue","contact.report"]) expect(await read(name, name.endsWith("conversation") ? { id } : {}, person)).toMatchObject({ status: "refused" });
  expect(await read("contact.queue")).toMatchObject({ value: [{ id, state: "open" }, { id: "second", state: "open" }] });
});

test("answers require the latest readable content in the playbook, including at gate release", async () => {
  await accept("contact.receive", message, inbox);
  const answer = { ...reply, kind: "answer" };
  await reject("contact.reply", answer, worker);
  for (const [page, version] of [["missing",1],["other",1],["guide",2]] as const) {
    await reject("contact.reply", { ...answer, sources: [{ id: page, version }] }, worker);
  }
  const sourced = { ...answer, sources: [{ id: "guide", version: 1 }] };
  await accept("role.set", { id: "assistant", permits: ["contact.reply","page.read"] });
  await accept("identity.assign", { id: person.id, roles: ["assistant"] });
  await reject("contact.reply", sourced, person);
  const held = "cmd-" + (seq + 1);
  expect(await send("contact.reply", sourced)).toMatchObject({ status: "held" });
  const command = { id: held, type: "contact.reply", actor: owner, input: sourced, principal: null, intent: { id: "help" }, expects: {} };
  await accept("page.revise", { id: "guide", title: "Guide", body: "Use the front entrance." });
  expect(await send("gate.approve", key.proof(kernel.space.id, command))).toMatchObject({ status: "refused" });
  await reject("contact.reply", sourced, worker);
  await accept("contact.reply", { ...answer, sources: [{ id: "guide", version: 3 }] }, worker);
  expect(kernel.space.eventsOfType("contact.replied")).toHaveLength(1);
});

test("each message counts once and the threshold forces handover, routing and exclusive takeover", async () => {
  await accept("contact.receive", message, inbox);
  await accept("contact.reply", reply, worker);
  await accept("contact.reply", reply, worker);
  await reject("contact.reply", { ...reply, asked: false }, worker);
  await accept("contact.receive", { ...message, message: "next" }, inbox);
  await reject("contact.reply", reply, worker);
  const latest = { ...reply, message: "next" };
  await reject("contact.reply", latest, worker);
  const escalate = { id, message: "next", asked: true, reason: "customer_asked" };
  await accept("contact.reply", { ...latest, kind: "handover" }, worker);
  await reject("contact.resolve", { id }, worker);
  await reject("contact.escalate", { ...escalate, reason: "declined" }, worker);
  await accept("contact.escalate", escalate, worker);
  const task = (kernel.space.eventsOfType("task.routed")[0]!.data as { id: string }).id;
  expect(await read("discussion.read", { item: "task:" + task })).toMatchObject({ value: { related: "conversation:" + id } });
  expect(await read("work.tasks")).toMatchObject({ value: { [task]: { role: "owner" } } });
  await reject("contact.takeover", { id, assignment: id });
  await accept("assignment.propose", { id, task, assignee: "owner" });
  await reject("contact.takeover", { id, assignment: id });
  await accept("assignment.confirm", { id });
  await accept("contact.takeover", { id, assignment: id });
  await reject("contact.reply", latest, worker);
  await reject("contact.handback", { id }, worker);
  await reject("contact.resolve", { id }, worker);
  const held = "cmd-" + (seq + 1);
  expect(await send("contact.reply", latest)).toMatchObject({ status: "held" });
  const command = { id: held, type: "contact.reply", actor: owner, input: latest, principal: null, intent: { id: "help" }, expects: {} };
  await accept("gate.approve", key.proof(kernel.space.id, command));
  expect(await read("contact.conversation", { id })).toMatchObject({ value: { state: "with_person", holder: "owner" } });
  await accept("contact.handback", { id });
  await accept("contact.reply", latest, worker);
  expect(await read("contact.report")).toMatchObject({ value: { escalations: { customer_asked: 1 }, states: { waiting: 1 } } });
});

test("the handover notice and classification must match the current inbound turn", async () => {
  const notice = { ...reply, asked: false, kind: "handover" };
  const escalate = { id, message: "m1", asked: false, reason: "no_answer" };
  await accept("contact.receive", message, inbox);
  await reject("contact.reply", { ...notice, kind: "invented" }, worker);
  await reject("contact.reply", { ...notice, text: " " }, worker);
  await reject("contact.reply", { ...notice, id: "unknown" }, worker);
  await accept("contact.reply", notice, worker);
  await reject("contact.reply", reply, worker);
  await reject("contact.escalate", { ...escalate, asked: true }, worker);
  for (const reason of ["customer_asked", "quality_hold", "other"]) await reject("contact.escalate", { ...escalate, reason }, worker);
  await accept("contact.receive", { ...message, message: "m2" }, inbox);
  await reject("contact.escalate", escalate, worker);
  await reject("contact.reply", { ...notice, message: "m2", kind: "closing" }, worker);
  await reject("contact.resolve", { id }, worker);
  await accept("contact.reply", { ...notice, message: "m2" }, worker);
  await accept("contact.sethold", { seat: "desk", task: "contact.reply", held: true });
  await accept("contact.reply", { ...notice, message: "m2" }, worker);
  await reject("contact.escalate", { ...escalate, message: "m2" }, worker);
  await accept("contact.escalate", { ...escalate, message: "m2", reason: "quality_hold" }, worker);
  await reject("contact.escalate", { ...escalate, message: "m2", reason: "quality_hold" }, worker);
});

test("only a person changes a task hold and resolution by quiet time uses the decision clock", async () => {
  for (const invalid of [{ threshold: 0 }, { threshold: 3 }, { handoverMs: 0 }, { quietMs: -1 }, { task: "other" }, { role: "missing" }]) await reject("contact.configure", { ...policy, ...invalid });
  await accept("contact.configure", { ...policy, threshold: 1 });
  await accept("contact.receive", message, inbox);
  await reject("contact.reply", reply, worker);
  const hold = { seat: "desk", task: "contact.reply", held: true };
  await reject("contact.sethold", hold, worker);
  await reject("contact.sethold", { ...hold, task: "missing" });
  await accept("contact.sethold", hold);
  await reject("contact.reply", { ...reply, asked: false }, worker);
  await accept("contact.sethold", { ...hold, held: false });
  clock = 20;
  await accept("contact.reply", { ...reply, asked: false }, worker);
  clock = 119;
  await reject("contact.resolve", { id, timeout: true });
  clock++;
  await accept("contact.resolve", { id, timeout: true });
  await reject("contact.reply", reply, worker);
  await reject("contact.resolve", { id });
  await accept("contact.receive", { ...message, message: "later" }, inbox);
  await reject("contact.resolve", { id, timeout: true });
  clock += 5;
  expect(await read("contact.report")).toMatchObject({ value: { states: { open: 1 }, waitingMs: 25 } });
});

test("worker resolution needs classification of every inbound", async () => {
  await accept("contact.receive", message, inbox);
  await reject("contact.resolve", { id }, worker);
});

for (const timeout of [false, true]) test("request window survives resolution with timeout=" + timeout, async () => {
  await accept("contact.receive", message, inbox);
  await accept("contact.reply", { ...reply, kind: "closing" }, worker);
  clock += policy.quietMs;
  await accept("contact.resolve", { id, timeout }, timeout ? owner : worker);
  await accept("contact.receive", { ...message, message: "again" }, inbox);
  await reject("contact.reply", { ...reply, message: "again", kind: "closing" }, worker);
  await accept("contact.escalate", { id, message: "again", asked: true, reason: "customer_asked" }, worker);
  expect(await read("contact.conversation", { id })).toMatchObject({ value: { asks: 2 } });
});

test("a burst requires one classification for each inbound", async () => {
  await accept("contact.receive", message, inbox);
  await accept("contact.receive", { ...message, message: "second" }, inbox);
  const latest = { ...reply, message: "second" };
  await reject("contact.reply", latest, worker);
  const earlier = [{ message: "m1", asked: true }];
  await reject("contact.reply", { ...latest, earlier }, worker);
  await reject("contact.escalate", { id, message: "second", asked: true, earlier: [...earlier, ...earlier], reason: "customer_asked" }, worker);
  await accept("contact.escalate", { id, message: "second", asked: true, earlier, reason: "customer_asked" }, worker);
  expect(await read("contact.conversation", { id })).toMatchObject({ value: { asks: 2, state: "with_person" } });
});

for (const failure of ["revoked", "spent", "budget"]) test("route without a handover notice when " + failure, async () => {
  await accept("contact.receive", message, inbox);
  if (failure === "revoked") await accept("mandate.revoke", { id: "support", version: 1 });
  else {
    const count = failure === "spent" ? 1 : 20;
    if (failure === "spent") {
      const mandate = { id: "support", seat: "desk", version: 2, intents: ["help"], expiresAt: "2027-02-01T00:00:00.000Z",
        grants: [{ type: "contact.reply", conditions: [], count }] };
      await accept("mandate.grant", { mandate, ...key.mandate(kernel.space.id, mandate) });
    }
    for (let i = 0; i < count; i++) await accept("contact.reply", reply, worker);
  }
  expect(await send("contact.reply", { ...reply, kind: "handover" }, worker)).toMatchObject({
    status: "refused", code: failure === "budget" ? "budget_exhausted" : "outside_mandate",
  });
  await accept("contact.escalate", { id, message: "m1", asked: true, reason: "no_answer" }, worker);
  expect(kernel.space.eventsOfType("task.routed").map(e => e.data)).toEqual([expect.objectContaining({
    definitionOfDone: expect.stringContaining("Tell the customer"),
  })]);
});

test("changed text on an inbound retry returns message_conflict", async () => {
  await accept("contact.receive", message, inbox);
  expect(await send("contact.receive", { ...message, text: "Different" }, inbox)).toMatchObject({
    status: "refused", code: "refused_by_module", message: "message_conflict",
  });
  expect(kernel.space.eventsOfType("contact.received")).toHaveLength(1);
});

test("the CRM view requires Contact permission for a contact transcript", async () => {
  await accept("contact.receive", message, inbox);
  await accept("contact.reply", reply, worker);
  await accept("role.set", { id: "viewer", permits: ["crm.conversations"] });
  await accept("identity.assign", { id: person.id, roles: ["viewer"] });
  expect(await read("crm.conversations", {}, person)).toEqual({ value: { [id]: { id, party: customer } } });
  expect(await read("crm.conversations")).toMatchObject({ value: { [id]: { messages: [{ text: message.text }, { text: reply.text }] } } });
});

for (const holder of ["other-agent", worker.id]) test("late triage seat cannot interrupt handover for " + holder, async () => {
  if (holder !== worker.id) await accept("identity.register", { id: holder, kind: "agent" });
  await accept("contact.receive", message, inbox);
  await accept("contact.reply", reply, worker);
  await accept("contact.receive", { ...message, message: "second" }, inbox);
  expect(await send("seat.create", { id: "triage", area: "triage", holder, intents: ["help"], budget: 0,
    tasks: [{ type: "contact.escalate", mode: "shadow" }] })).toMatchObject({ status: "refused", code: "invalid_input" });
  await accept("contact.reply", { ...reply, message: "second", kind: "handover" }, worker);
  await accept("contact.escalate", { id, message: "second", asked: true, reason: "customer_asked" }, worker);
  expect(kernel.space.eventsOfType("task.routed")).toHaveLength(1);
  expect(await read("contact.queue")).toMatchObject({ value: [{ id, state: "with_person" }] });
});

for (const threshold of [1, 2]) test("silent worker after handover at threshold " + threshold, async () => {
  await accept("contact.configure", { ...policy, threshold, handoverMs: 100 });
  await accept("contact.receive", message, inbox);
  const notice = { ...reply, kind: "handover" };
  await accept("contact.reply", notice, worker);
  clock = 60;
  await accept("contact.reply", notice, worker);
  await accept("contact.receive", { ...message, message: "later" }, inbox);
  const reason = threshold === 1 ? "customer_asked" : "no_answer";
  expect(await read("contact.queue")).toMatchObject({ value: [{ id, pending: { reason, ageMs: 60 } }] });
  clock = 99;
  await reject("contact.resolve", { id, timeout: true }, inbox);
  clock++;
  await accept("contact.resolve", { id, timeout: true }, inbox);
  await reject("contact.resolve", { id, timeout: true }, inbox);
  expect(kernel.space.eventsOfType("task.routed")).toHaveLength(1);
  expect(await read("contact.conversation", { id })).toMatchObject({ value: { state: "with_person", asks: 1 } });
  expect(await read("contact.report")).toMatchObject({ value: { sweepEscalations: 1, escalations: { [reason]: 1 } } });
});

test("a hold keeps the default handover timer an unclassified message started", async () => {
  await accept("contact.receive", message, inbox);
  clock = 500;
  await accept("contact.sethold", { seat: "desk", task: "contact.reply", held: true });
  clock = 15 * 60_000 - 1;
  await reject("contact.escalate", { id, timeout: true }, inbox);
  clock++;
  await accept("contact.escalate", { id, timeout: true }, inbox);
  expect(kernel.space.eventsOfType("task.routed").map(e => e.data)).toMatchObject([{ role: "owner", definitionOfDone: expect.stringContaining("Tell the customer") }]);
  expect(await read("contact.report")).toMatchObject({ value: { sweepEscalations: 1, escalations: { no_answer: 1 } } });
});

test("lowering the threshold starts a handover deadline without a notice", async () => {
  await accept("contact.receive", message, inbox);
  await accept("contact.reply", reply, worker);
  clock = 400;
  await accept("contact.configure", { ...policy, threshold: 1, handoverMs: 50 });
  clock += 50;
  await accept("contact.resolve", { id, timeout: true }, inbox);
  expect(await read("contact.report")).toMatchObject({ value: { sweepEscalations: 1, escalations: { customer_asked: 1 } } });
});

test("a silent worker cannot keep a customer from a person", async () => {
  await accept("contact.receive", message, inbox);
  await accept("contact.receive", { ...message, message: "m2", text: "A person, please." }, inbox);
  expect(await read("contact.queue")).toMatchObject({ value: [{ id, pending: { reason: "no_answer", ageMs: 0 } }] });
  clock = 15 * 60_000 - 1;
  await reject("contact.escalate", { id, timeout: true }, inbox);
  clock++;
  await accept("contact.escalate", { id, timeout: true }, inbox);
  expect(await read("contact.report")).toMatchObject({ value: { sweepEscalations: 1, escalations: { no_answer: 1 } } });
  expect(await read("contact.queue")).toMatchObject({ value: [{ id, state: "with_person" }] });
});

test("a classified escalation by an agent comes only from the seat holder", async () => {
  const other: Actor = { id: "other", kind: "agent" };
  await accept("identity.register", other);
  await accept("delegation.grant", { agent: other.id, principal: "owner", cap: ["contact.escalate"] });
  await accept("contact.receive", message, inbox);
  expect(await send("contact.escalate", { id, message: "m1", asked: false, reason: "no_answer" }, other))
    .toMatchObject({ status: "refused", message: "Expected the contact seat's holder." });
  await accept("contact.escalate", { id, message: "m1", asked: false, reason: "no_answer" }, worker);
});

test("a misconfigured schedule warns once and still hands customers to a person", async () => {
  await accept("identity.register", deadlineActor);
  await accept("delegation.grant", { agent: deadlineActor.id, principal: owner.id, cap: [...deadlineCap, "contact.report"] });
  let fire!: () => Promise<void>;
  const errors: unknown[] = [];
  const stop = contactDeadline(kernel, operations(kernel), "60", tick => { fire = tick; return () => {}; },
    error => errors.push(error)).start();
  expect(errors.map(String)).toEqual([expect.stringContaining("delegation holds more than")]);
  await accept("contact.configure", { ...policy, handoverMs: 25 });
  await accept("contact.receive", message, inbox);
  clock = 30;
  await fire();
  await fire();
  expect(kernel.space.eventsOfType("task.routed")).toMatchObject([{ actor: deadlineActor }]);
  expect(errors.map(String)).toEqual([expect.stringContaining("delegation holds more than"),
    expect.stringContaining("should be shorter than handoverMs")]);
  await stop();
});
test("legacy contact events upcast to the same value-free shape as new messages", async () => {
  const old = kernel.space.catalog.latest("contact.received", 1, { ...message, values: { secret: true } });
  expect(old).toEqual({ v: 2, data: message });
  await accept("contact.receive", message, inbox);
  expect(kernel.space.eventsOfType("contact.received")).toMatchObject([old]);
});

const clear = ruleGrade({ messages: [], pages: [], escalations: [] });
async function delegateGrader() {
  await accept("identity.register", graderActor);
  await accept("delegation.grant", { agent: graderActor.id, principal: owner.id, cap: graderCap });
}
async function finish(caseId: string) {
  if (caseId !== id) await accept("conversation.open", { id: caseId, party: customer });
  await accept("contact.receive", { ...message, id: caseId, message: caseId }, inbox);
  await accept("contact.reply", { ...reply, id: caseId, message: caseId, asked: false }, worker);
  await accept("contact.resolve", { id: caseId }, worker);
}
test("quality policy defaults, migration and limits", async () => {
  expect(kernel.space.readLatest({ stream: "contact-policy:settings" })[0].data).toMatchObject(qualityDefaults);
  expect(kernel.space.catalog.latest("contact.configured", 2, { ...policy, threshold: 2, handoverMs: 100 }).data)
    .toMatchObject(qualityDefaults);
  for (const setting of [{ sampleShare: -1 }, { sampleShare: 1.01 }, { maxBadShare: -1 }, { qualityWindow: 1.5 }]) {
    await reject("contact.configure", { ...policy, ...setting });
  }
});

for (const [kind, elapsed, sampled] of [
  ["answer", 99, true], ["closing", 99, true], ["question", 99, true], ["handover", 99, true], ["closing", 100, false],
] as const) test("quiet-time sample " + kind + " at " + elapsed, async () => {
  await accept("contact.configure", { ...policy, sampleShare: 0 });
  await accept("contact.receive", message, inbox);
  await accept("contact.reply", { ...reply, kind, asked: false, sources: [{ id: "guide", version: 1 }] }, worker);
  clock = elapsed;
  await accept("contact.receive", { ...message, message: "again" }, inbox);
  expect(await read("contact.samples")).toMatchObject({ value: [] });
  if (kind === "handover") {
    await accept("contact.escalate", { id, message: "again", asked: false, reason: "no_answer" }, worker);
  } else {
    await accept("contact.reply", { ...reply, message: "again", asked: false }, worker);
    await accept("contact.resolve", { id }, worker);
  }
  expect(await read("contact.samples")).toMatchObject({ value: sampled ? [{ id }] : [] });
});

test("two contextual yes replies and a revised citation are observations only", async () => {
  await accept("contact.configure", { ...policy, threshold: 1, sampleShare: 0 });
  await accept("contact.receive", { ...message, text: "I have a question about my booking." }, inbox);
  await accept("contact.reply", { ...reply, asked: false, text: "Is it about the entrance?" }, worker);
  await accept("contact.receive", { ...message, message: "entrance", text: "yes" }, inbox);
  await accept("contact.reply", { ...reply, message: "entrance", kind: "answer", asked: false,
    text: "Use the side entrance. Would you like a person?", sources: [{ id: "guide", version: 1 }] }, worker);
  clock = 200;
  await accept("contact.receive", { ...message, message: "again", text: "yes" }, inbox);
  await accept("contact.escalate", { id, message: "again", asked: true, reason: "customer_asked" }, worker);
  await accept("page.revise", { id: "guide", title: "Guide", body: "Use a different entrance." });
  const result = await read("contact.samples") as { value: Parameters<typeof ruleGrade>[0][] };
  expect(result.value[0].pages).toEqual([{ id: "guide", version: 1, body: "Use the side entrance.", changed: true }]);
  expect(ruleGrade(result.value[0]).rationale).toContain("repeated wording");
  expect(ruleGrade(result.value[0])).toMatchObject({ missedRequest: false, ok: true, falseStatement: false,
    rationale: expect.stringContaining("revision has since changed") });
  expect(await read("contact.samples", {}, inbox)).toMatchObject({ status: "refused" });
});

test("two graders, rolling window, exact floor, atomic hold and one owner task per engagement", async () => {
  await accept("contact.configure", { ...policy, sampleShare: 1, qualityWindow: 2, maxBadShare: 0.5 });
  await delegateGrader();
  const grade = { id, grader: "rule", verdict: clear };
  await reject("contact.grade", grade, graderActor);
  for (const caseId of [id, "second", "third"]) await finish(caseId);
  await reject("contact.grade", grade);
  await reject("contact.grade", grade, worker);
  for (const invalid of [{ grader: "model" }, { recordingHash: "a".repeat(64) },
    { verdict: { ...clear, falseStatement: true } }, { verdict: { ...clear, rationale: " " } }]) {
    await reject("contact.grade", { ...grade, ...invalid }, graderActor);
  }
  await accept("contact.grade", { ...grade, verdict: { ...clear, ok: false, needlessEscalation: true } }, graderActor);
  await reject("contact.grade", grade, graderActor);
  const bad = { ...grade, verdict: { ...clear, ok: false, missedRequest: true } };
  await accept("contact.grade", { ...bad, id: "second" }, graderActor);
  expect(await read("contact.report")).toMatchObject({ value: { quality: [{ graded: 2, bad: 1, needless: 1, held: false }] } });
  await accept("contact.grade", { ...bad, id: "third" }, graderActor);
  const model = { ...bad, grader: "model", model: "test", recordingHash: "a".repeat(64) };
  await accept("contact.grade", { ...model, id: "second" }, graderActor);
  const hold = kernel.space.eventsOfType("contact.holdset")[0];
  expect(hold).toMatchObject({ actor: graderActor, data: { reason: "quality", held: true } });
  expect(kernel.space.eventsOfCommand(hold.command!).map(e => e.type)).toContain("contact.graded");
  expect(kernel.space.eventsOfType("task.routed")).toMatchObject([{ command: hold.command,
    data: { role: "owner", definitionOfDone: expect.stringContaining('["third","second"]') } }]);
  await accept("contact.sethold", { seat: policy.seat, task: policy.task, held: false });
  await accept("contact.grade", { ...model, id: "third" }, graderActor);
  expect(kernel.space.eventsOfType("task.routed")).toHaveLength(1);
  expect(await read("contact.samples")).toMatchObject({ value: [{ id, pending: ["model"] }] });
  expect(await read("contact.report")).toMatchObject({ value: { quality: [{ graded: 0, bad: 0, needless: 0, held: false }] } });
});

test("grader recovers from missing delegation, missing replay retries without duplicating rule grade", async () => {
  await accept("contact.configure", { ...policy, sampleShare: 1 });
  await finish(id);
  const errors: unknown[] = [];
  const service = contactGrader(kernel, operations(kernel), "missing-replay", [], e => errors.push(e));
  await service.tick();
  await service.tick();
  expect(errors).toHaveLength(1);
  await delegateGrader();
  await service.tick();
  await service.tick();
  expect(errors).toHaveLength(2);
  clock += 86_400_000;
  await service.tick();
  expect(errors).toHaveLength(3);
  expect(kernel.space.eventsOfType("contact.graded")).toMatchObject([{ actor: graderActor, data: { grader: "rule" } }]);
  expect(await read("contact.samples", { grader: "rule" })).toMatchObject({ value: [] });
});

test("a silent new arrival on hold is routed under quality_hold by the deadline", async () => {
  await accept("contact.sethold", { seat: policy.seat, task: policy.task, held: true });
  await accept("contact.receive", message, inbox);
  clock = 15 * 60_000;
  await accept("contact.escalate", { id, timeout: true }, inbox);
  expect(kernel.space.eventsOfType("contact.escalated")).toMatchObject([{ data: { reason: "quality_hold" } }]);
});

test("no-answer evidence uses the playbook at handover and respects current read authority", async () => {
  await accept("contact.configure", { ...policy, sampleShare: 1 });
  await accept("contact.receive", message, inbox);
  await accept("contact.escalate", { id, message: message.message, asked: false, reason: "no_answer" }, worker);
  await accept("page.revise", { id: "guide", title: "Guide", body: "New instructions" });
  await accept("page.create", { id: "late", parent: "book", title: "Late", body: "Later", readRoles: [] });
  const result = await read("contact.samples") as { value: Parameters<typeof ruleGrade>[0][] };
  expect(result.value[0].pages.map(p => p.id)).toEqual(["book", "guide"]);
  expect(result.value[0].pages[1]).toMatchObject({ version: 1, body: "Use the side entrance." });
  expect(ruleGrade(result.value[0]).needlessEscalation).toBe(false);
  await accept("delegation.grant", { agent: inbox.id, principal: owner.id, cap: ["contact.samples"] });
  expect(await read("contact.samples", {}, inbox)).toMatchObject({ value: [{ pages: [], complete: false }] });
});

test("invalid record settings leave rule grading active and report configuration only once", async () => {
  await accept("contact.configure", { ...policy, sampleShare: 1 });
  await finish(id);
  await delegateGrader();
  const errors: unknown[] = [];
  const service = contactGrader(kernel, operations(kernel), undefined, ["--record"], e => errors.push(e));
  await service.tick();
  await service.tick();
  expect(errors).toHaveLength(1);
  expect(kernel.space.eventsOfType("contact.graded")).toMatchObject([{ data: { grader: "rule" } }]);
});

test("one bad conversation fits the default allowance during warm-up and at 50 grades", async () => {
  await accept("contact.configure", { ...policy, sampleShare: 1 });
  await delegateGrader();
  const bad = { ...clear, ok: false, falseStatement: true };
  for (let n = 1; n <= 51; n++) {
    const caseId = "window-" + n;
    await accept("conversation.open", { id: caseId, party: customer });
    await accept("contact.receive", { ...message, id: caseId, message: caseId }, inbox);
    await accept("contact.escalate", { id: caseId, message: caseId, asked: false, reason: "no_answer" }, worker);
    const verdict = n === 2 || n === 51 ? bad : clear;
    await accept("contact.grade", { id: caseId, grader: "rule", verdict }, graderActor);
    if (n === 2 || n >= 50) {
      const expected = { graded: Math.min(n, 50), bad: n === 51 ? 2 : 1, held: n === 51 };
      expect(await read("contact.report")).toMatchObject({ value: { quality: [expected] } });
    }
  }
});

test("the seat holder cannot consume an outstanding grade even with the delegation", async () => {
  await accept("contact.configure", { ...policy, sampleShare: 1 });
  await delegateGrader();
  await finish(id);
  await accept("delegation.grant", { agent: worker.id, principal: owner.id, cap: ["contact.grade"] });
  const grade = { id, grader: "model", model: "test", recordingHash: "a".repeat(64), verdict: clear };
  await reject("contact.grade", grade, worker);
  await accept("contact.grade", grade, graderActor);
});

test("a broad grader delegation warns once and still grades", async () => {
  await accept("contact.configure", { ...policy, sampleShare: 1 });
  await delegateGrader();
  await accept("delegation.grant", { agent: graderActor.id, principal: owner.id, cap: [...graderCap, "contact.queue"] });
  await finish(id);
  const errors: unknown[] = [];
  const service = contactGrader(kernel, operations(kernel), undefined, [], e => errors.push(e));
  await service.tick();
  await service.tick();
  expect(errors).toHaveLength(1);
  expect(kernel.space.eventsOfType("contact.graded")).toHaveLength(1);
});

test("cap and missing replay warnings each recur only on the next UTC day", async () => {
  await accept("contact.configure", { ...policy, sampleShare: 1 });
  await delegateGrader();
  for (const caseId of [id, "second"]) await finish(caseId);
  const dir = mkdtempSync(join(tmpdir(), "cap-"));
  try {
    const errors: unknown[] = [];
    const api = operations(kernel);
    // Exercise both real failure types in one sweep without constructing a live client.
    const service = contactGrader(kernel, { ...api, async call(name, input, caller) {
      if (name === "contact.grade") reserveCall(dir, 1, new Date(clock));
      return api.call(name, input, caller);
    } }, dir, [], error => errors.push(error));
    for (const day of [0, 1]) {
      clock = day * 86_400_000;
      reserveCall(dir, 1, new Date(clock));
      await service.tick();
      await service.tick();
      expect(errors).toHaveLength((day + 1) * 2);
      expect(errors.at(-2)).toMatchObject({ error: expect.objectContaining({ message: "Daily grader call cap reached." }) });
      expect(errors.at(-1)).toMatchObject({ error: expect.objectContaining({ message: expect.stringContaining("Missing fence") }) });
    }
  } finally { rmSync(dir, { recursive: true }); }
});
