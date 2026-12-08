import { defineModule, isObject, kernelRecords, mandatePermitsField, rebuild,
  type Actor, type Projection, type ProjectionQuery, type Space } from "@singularity/kernel";
import { gradeSchema, qualityDefaults, selected, validVerdict, withGrade, windowReport, type Kind, type Sample,
  type QualityPolicy, type Verdict } from "./quality";
import { mentionsForeignCheckout } from "./checkout";
import { crm } from "../crm";
import { notElapsed } from "./deadline";
import { routedTaskUpdate, updateRoutedTask, work } from "../work";
import { requests as paymentRequests } from "../erp/payments";
import { knowledge, readPage } from "../knowledge";
import { object, record, string } from "../schema";

export const reasons = ["no_answer", "outside_mandate", "customer_asked", "declined", "quality_hold"] as const;
const number = { type: "number" } as const;
const flag = { type: "boolean" } as const;
const key = { id: string };
const assessment = object({ message: string, asked: flag });
const latest = { ...key, ...assessment.properties, earlier: { type: "array", items: assessment } } as const;
type Assessment = { message: string; asked: boolean };
type Turn = Assessment & { earlier?: Assessment[] };
const receive = object({ ...key, channel: string, customer: string, message: string, text: string });
const inbound = { ...object({ ...receive.properties, sender: string, receivedAt: number, unsupported: flag }),
  optional: ["sender", "receivedAt", "unsupported"] } as const;
const identified = { ...object({ ...inbound.properties, alias: string }),
  optional: [...inbound.optional, "alias"] } as const;
const scoped = { ...object({ ...identified.properties, account: string }),
  optional: [...identified.optional, "account"] } as const;
const update = object({ ...key, message: string, action: { type: "enum", values: ["edit", "retract", "reaction"] },
  value: string, revision: number });
const delivery = { ...object({ id: string, reply: number, status: { type: "enum",
  values: ["attempt", "accepted", "echoed", "sent", "delivered", "read", "failed"] }, external: string, reason: string, customerMustWrite: flag }),
  optional: ["external", "reason", "customerMustWrite"] } as const;
// Retain the historical schema so existing logs still validate before projection.
const legacyReceive = { ...object({ ...receive.properties, values: { type: "json" } }), optional: ["values"] } as const;
function upgradeReceived(data: unknown) {
  if (!isObject(data)) throw new Error("Invalid historical contact message");
  const { id, channel, customer, message, text } = data;
  return { id, channel, customer, message, text };
}
const reply = { ...object({ ...latest, kind: { type: "enum", values: ["answer", "question", "handover", "closing"] },
  text: string, sources: { type: "array", items: object({ id: string, version: number }) } }),
  optional: ["sources", "earlier"] } as const;
const escalation = { ...object({ ...latest, reason: { type: "enum", values: reasons } }),
  optional: ["earlier"] } as const;
const hold = object({ seat: string, task: string, held: flag });
const config = object({ seat: string, task: string, role: string, playbook: string, threshold: number,
  quietMs: number });
const defaultHandoverMs = 15 * 60_000;
type Config = QualityPolicy & { seat: string; task: string; role: string; playbook: string; threshold: number;
  quietMs: number; handoverMs: number };
type State = "open" | "waiting" | "with_person" | "resolved";
type Reason = typeof reasons[number];
interface Conversation {
  id: string; channel: string; customer: string; state: State; message: string; asks: number; handledAsks: number;
  windowStart: number; asked?: boolean;
  account?: string; failureReason?: string; customerMustWrite?: boolean; aliases?: string[]; sender?: string;
  lastReply?: number; needsPerson?: boolean; pendingSince?: number; sweepEscalations?: number;
  wroteAgainAt?: number; reminderSince?: number; lastReminder?: number; failedReply?: number;
  holder?: string; task?: string; role?: string; updated: number; waitingSince: number; waitMs: number;
  escalations: Reason[]; messages: Record<string, unknown>[]; handover: boolean;
}
const conversations: Projection<Map<string, Conversation>> = {
  init: () => new Map(),
  apply(state, event) {
    if (event.type === "contact.senderlinked") {
      const { id, alias } = event.data as { id: string; alias: string };
      const row = state.get(id);
      if (!row) return state;
      return new Map(state).set(id, { ...row, aliases: [...row.aliases ?? [], alias] });
    }
    if (!["contact.received", "contact.replied", "contact.escalated", "contact.taken", "contact.returned",
      "contact.followup", "contact.observed", "contact.updated", "contact.deliveryrecorded", "contact.resolved",
      "contact.reminded", "contact.deliveryconfirmed", "contact.undelivered"].includes(event.type)) return state;
    const data = event.data as Conversation & Turn & { text: string; kind: string; reason: Reason; timeout?: boolean };
    const at = Date.parse(event.at);
    const previous = state.get(data.id);
    const row: Conversation = previous ? { ...previous } : { id: data.id, customer: data.customer,
      channel: data.channel, state: "open", message: "", asks: 0, handledAsks: 0, windowStart: 0, waitMs: 0, waitingSince: at,
      updated: at, escalations: [], messages: [], handover: false };
    if (event.type === "contact.deliveryconfirmed") {
      const d = event.data as { reply: number; release?: boolean };
      if (row.failedReply === d.reply) {
        delete row.failureReason;
        delete row.failedReply;
        delete row.customerMustWrite;
      }
      if (d.release) {
        row.state = "waiting";
        row.handover = row.messages.find(m => m.seq === d.reply)?.kind === "handover";
        delete row.task;
        delete row.role;
      }
    }
    if (event.type === "contact.reminded") {
      row.lastReminder = at;
      delete row.reminderSince;
    }
    if (["contact.observed", "contact.taken", "contact.returned", "contact.resolved"].includes(event.type)) {
      delete row.wroteAgainAt;
      delete row.reminderSince;
    }
    if (event.type === "contact.deliveryrecorded") {
      const d = event.data as { external?: string; reply: number };
      if (!previous?.account || !d.external) return state;
      row.messages = row.messages.map(m => m.seq === d.reply ? { ...m, external: d.external } : m);
    }
    if (event.type === "contact.updated") {
      const d = event.data as { message: string; action: string; value: string; revision: number };
      row.messages = row.messages.map(m => {
        if (m.external !== d.message) return m;
        const revisions = m.revisions as Record<string, number> | undefined;
        const changed = { ...m, revisions: { ...revisions, [d.action]: d.revision } };
        if (d.action === "reaction") return { ...changed, reaction: d.value };
        if (d.action === "retract") return { ...changed, retracted: true };
        if (m.direction === "out") return { ...changed, originalText: m.originalText ?? m.text, text: d.value };
        const originalText = m.originalText ?? (isObject(m.customerData) && m.customerData.text);
        return { ...changed, originalText, customerData: { text: d.value } };
      });
    }
    if (event.type === "contact.followup") {
      row.state = "with_person";
      row.role = data.role;
      row.task = data.task;
      delete row.needsPerson;
    }
    if (event.type === "contact.observed") {
      row.account = data.account;
      row.sender = data.sender;
      row.state = "with_person";
      row.handover = false;
      delete row.needsPerson;
      row.role = data.role;
      row.task = data.task;
      row.messages = [...row.messages, { direction: "out", actorKind: "person", external: data.message,
        text: data.text, at: event.at }];
    }
    if (event.type === "contact.undelivered" && row.account) {
      row.failedReply = (event.data as { reply: number }).reply;
      row.failureReason = data.reason;
      row.customerMustWrite = data.customerMustWrite;
    }
    if (event.type === "contact.undelivered" ||
        (event.type === "contact.received" && (event.data as { unsupported?: boolean }).unsupported)) {
      if (row.state !== "with_person") {
        row.needsPerson = true;
        row.state = "open";
      }
      row.handover = false;
    }
    if (event.type === "contact.received") {
      const { sender, alias } = event.data as { sender?: string; alias?: string };
      if (alias && !row.aliases?.includes(alias)) row.aliases = [...row.aliases ?? [], alias];
      if (row.state === "with_person" && !row.holder) {
        row.wroteAgainAt = at;
        row.reminderSince ??= at;
      }
      if (data.account) row.account = data.account;
      if (sender) row.sender = sender;
      if (row.state !== "with_person") row.state = "open";
      delete row.customerMustWrite;
      row.message = data.message;
      delete row.asked;
      row.messages = [...row.messages, { direction: "in", ...(row.account && { external: data.message }), message: data.message, at: event.at,
        customerData: { text: data.text } }];
    }
    if (event.type === "contact.replied" || (event.type === "contact.escalated" && !data.timeout)) {
      const assessments = new Map([...data.earlier ?? [], data].map(a => [a.message, a.asked]));
      row.messages = row.messages.map((m, index) => {
        const asked = assessments.get(String(m.message));
        if (m.direction !== "in" || m.asked !== undefined || asked === undefined) return m;
        if (asked) {
          row.asks++;
          if (index < row.windowStart) row.handledAsks++;
        }
        return { ...m, asked, ...(event.actor.kind !== "agent" && { classifiedBy: event.actor.kind }) };
      });
      row.asked = data.asked;
    }
    if (event.type === "contact.replied") {
      row.lastReply = event.seq;
      row.messages = [...row.messages, { ...event.data as object, direction: "out", ...(row.account && { seq: event.seq }), actorKind: event.actor.kind,
        at: event.at }];
      row.handover = data.kind === "handover" && !row.holder;
      if (row.state !== "with_person") row.state = "waiting";
    }
    if (event.type === "contact.escalated") {
      delete row.needsPerson;
      row.state = "with_person";
      if (data.timeout) row.sweepEscalations = (row.sweepEscalations ?? 0) + 1;
      row.role = data.role;
      row.task = data.task;
      row.escalations = [...row.escalations, data.reason];
      row.handover = false;
    }
    if (event.type === "contact.taken") row.holder = event.actor.id;
    if (event.type === "contact.returned" || event.type === "contact.resolved") {
      row.state = event.type === "contact.returned" ? "open" : "resolved";
      delete row.holder;
      delete row.task;
      delete row.role;
      row.handover = false;
      if (event.actor.kind === "person" && !data.timeout) {
        row.handledAsks = row.asks;
        row.windowStart = row.messages.length;
      }
    }
    if (previous?.state === "open" && row.state !== "open") row.waitMs += at - row.waitingSince;
    if (previous?.state !== "open" && row.state === "open") row.waitingSince = at;
    row.updated = at;
    return new Map(state).set(row.id, row);
  },
};
const policy: Projection<Config | undefined> = {
  init: () => undefined, apply: (state, event) => event.type === "contact.configured" ? event.data as Config : state,
};
const holds: Projection<Map<string, boolean>> = { init: () => new Map(), apply(state, event) {
  if (event.type !== "contact.holdset") return state;
  const { seat, task, held } = event.data as { seat: string; task: string; held: boolean };
  return new Map(state).set(JSON.stringify([seat, task]), held);
} };
function change<T extends { id: string }>(type: string, input: T) { return record(type, "contact:" + input.id, input); }
const refuse = (refusal: string) => ({ refusal });
// A turn covers the latest inbound plus every still-unclassified earlier inbound.
function requestCount(row: Conversation, input: Turn): number | undefined {
  if (input.message !== row.message || (row.asked !== undefined && row.asked !== input.asked)) return;
  const earlier = new Map(input.earlier?.map(a => [a.message, a.asked]));
  if (earlier.size !== (input.earlier?.length ?? 0)) return;
  let count = row.asks - row.handledAsks;
  for (const [index, m] of row.messages.entries()) {
    if (m.direction !== "in" || m.asked !== undefined) continue;
    const message = String(m.message);
    const asked = message === input.message ? input.asked : earlier.get(message);
    if (asked === undefined) return;
    if (message !== input.message) earlier.delete(message);
    if (asked && index >= row.windowStart) count++;
  }
  return earlier.size ? undefined : count;
}
// A conversation is pending when it must reach a person unless the worker acts first. A message
// the worker has not classified is pending too, so a silent worker cannot keep a customer waiting.
function pendingReason(row: Conversation, policy: Config | undefined, holds: Map<string, boolean>) {
  if (!policy || row.state === "resolved" || row.state === "with_person") return;
  if (row.asks - row.handledAsks >= policy.threshold) return "customer_asked";
  if (holds.get(JSON.stringify([policy.seat, policy.task]))) return "quality_hold";
  if (row.needsPerson || row.handover ||
      row.messages.some(m => m.direction === "in" && m.asked === undefined)) return "no_answer";
}

interface Sampling {
  rows: Map<string, Sample>;
  conversations: Map<string, Conversation>;
  replies: Map<string, number>;
  wroteAgain: Set<string>;
  policy?: Config;
}
// Replay policy and conversation state to capture the evidence and policy at selection time.
// Once sampled, the snapshot owns the evidence and the temporary tracking rows can be discarded.
const samples: Projection<Sampling> = {
  init: () => ({ rows: new Map(), conversations: new Map(), replies: new Map(), wroteAgain: new Set() }),
  apply(state, event) {
    const settings = policy.apply(state.policy, event);
    if (settings !== state.policy) return { ...state, policy: settings };
    const id = (event.data as { id?: string } | null)?.id;
    if (!id) return state;
    const sample = state.rows.get(id);
    if (sample) {
      if (event.type !== "contact.graded") return state;
      const { grader, verdict } = event.data as { grader: Kind; verdict: Verdict };
      const graded = withGrade(sample, grader, verdict, event.seq);
      if (grader === "model") graded.modelAt = Date.parse(event.at);
      const rows = new Map(state.rows).set(id, graded);
      return { ...state, rows };
    }
    const pending = conversations.apply(state.conversations, event);
    if (pending === state.conversations) return state;
    const next = { ...state, conversations: pending };
    const at = Date.parse(event.at);
    if (event.type === "contact.replied" && event.actor.kind === "agent") {
      next.replies = new Map(state.replies).set(id, at);
    }
    const lastReply = state.replies.get(id);
    if (settings && event.type === "contact.received" && lastReply !== undefined && at - lastReply < settings.quietMs) {
      next.wroteAgain = new Set(state.wroteAgain).add(id);
    }
    if (!settings || (event.type !== "contact.resolved" && event.type !== "contact.escalated")) return next;
    const row = pending.get(id)!;
    if (state.wroteAgain.has(id) || row.escalations.includes("customer_asked") ||
        selected(event.spaceId ?? event.space, id, settings.sampleShare)) {
      next.rows = new Map(state.rows).set(id, { id, policy: settings, seq: event.seq, messages: row.messages,
        escalations: row.escalations, grades: {}, sampledAt: at });
      pending.delete(id);
      next.replies = new Map(next.replies);
      next.replies.delete(id);
      next.wroteAgain = new Set(next.wroteAgain);
      next.wroteAgain.delete(id);
    }
    return next;
  },
};
interface Desk {
  policies: Map<string, Config>;
  conversations: Map<string, Conversation>;
  policy?: Config;
  holds: Map<string, boolean>;
  lifts: Map<string, number>;
}
const desk: Projection<Desk> = {
  init: () => ({ conversations: new Map(), holds: new Map(), lifts: new Map(), policies: new Map() }),
  apply(state, event) {
    const settings = policy.apply(state.policy, event);
    const quality = holds.apply(state.holds, event);
    const rows = conversations.apply(state.conversations, event);
    const id = (event.data as { id?: string } | null)?.id ?? "";
    let { lifts, policies } = state;
    if (settings && settings !== state.policy) {
      policies = new Map(policies).set(JSON.stringify([settings.seat, settings.task]), settings);
    }
    if (event.type === "contact.holdset") {
      const { seat, task, held } = event.data as { seat: string; task: string; held: boolean };
      const key = JSON.stringify([seat, task]);
      if (!held && state.holds.get(key)) lifts = new Map(lifts).set(key, event.seq);
    }
    const policyChanged = settings !== state.policy || quality !== state.holds;
    if (!policyChanged && rows === state.conversations) return state;
    const next = rows === state.conversations ? new Map(rows) : rows;
    const affected = policyChanged ? rows.values() : [next.get(id)!];
    for (const row of affected) {
      const since = pendingReason(row, settings, quality) ? row.pendingSince ?? Date.parse(event.at) : undefined;
      if (since !== row.pendingSince) next.set(row.id, { ...row, pendingSince: since });
    }
    return { lifts, policies, conversations: next, policy: settings, holds: quality };
  },
};
function checkQuality(events: ReturnType<typeof record>["events"], rows: Iterable<Sample>, policy: QualityPolicy,
  desk: Desk, tasks: ReadonlyMap<string, unknown>, id: string) {
  const { seat, task } = policy;
  const key = JSON.stringify([seat, task]);
  const measured = windowReport(rows, policy, desk.lifts.get(key));
  if (measured.bad > Math.floor(policy.maxBadShare * policy.qualityWindow) && !desk.holds.get(key)) {
    const notice = "quality-" + id;
    if (tasks.has(notice)) return refuse("Task id already in use.");
    events.push({ type: "contact.holdset", stream: "contact-policy:holds", v: 2,
      data: { seat, task, held: true, reason: "quality" } });
    events.push(...record("task.routed", "task:" + notice, { id: notice, role: "owner", item: "quality:" + task,
      definitionOfDone: "Quality hold engaged on " + task + ": review the sampled conversations " +
        JSON.stringify(measured.ids) }).events);
  }
  return { events };
}
function routeHandover(row: Conversation, role: string, tasks: ReadonlyMap<string, unknown>, commandId: string,
  input: { reason: Reason; timeout?: boolean; message?: string; asked?: boolean; earlier?: Assessment[] }) {
  const task = "handover-" + commandId;
  if (tasks.has(task)) return refuse("Task id already in use.");
  return { events: [{ type: "contact.escalated", v: 2, stream: "contact:" + row.id, data: { ...input, id: row.id,
    role, task } },
    ...record("task.routed", "task:" + task, { id: task, role, item: "conversation:" + row.id,
      definitionOfDone: (row.handover ? "" : "Tell the customer a person will follow up. ") +
        "Follow up with the customer and resolve or return the conversation." }).events] };
}
function sweep(row: Conversation, policy: Config, holds: Map<string, boolean>, tasks: ReadonlyMap<string, unknown>,
  id: string, now: Date) {
  if (row.state === "with_person") {
    if (row.holder || !row.role || row.reminderSince === undefined) return refuse(notElapsed);
    const since = Math.max(row.reminderSince, row.lastReminder ?? 0);
    if (now.getTime() - since < policy.handoverMs) return refuse(notElapsed);
    const task = "reminder-" + id;
    if (tasks.has(task)) return refuse("Task id already in use.");
    return { events: [...change("contact.reminded", { id: row.id }).events,
      ...record("task.routed", "task:" + task, { id: task, role: row.role, item: "conversation:" + row.id,
        definitionOfDone: "The customer wrote again. Arrange takeover of the outstanding handover." }).events] };
  }
  const reason = pendingReason(row, policy, holds);
  if (!reason || row.pendingSince === undefined || now.getTime() - row.pendingSince < policy.handoverMs)
    return refuse(notElapsed);
  return routeHandover(row, policy.role, tasks, id, { reason, timeout: true });
}
const settingsSchema = object({ ...config.properties, handoverMs: number });
const qualitySettings = object({ ...settingsSchema.properties, sampleShare: number,
  qualityWindow: number, maxBadShare: number });
const configuration = { ...qualitySettings,
  optional: ["threshold", "handoverMs", "sampleShare", "qualityWindow", "maxBadShare"] } as const;
const escalationCommand = { ...object({ ...escalation.properties, timeout: flag }), optional: ["message", "asked",
  "reason", "earlier", "timeout"] } as const;
const escalated = { ...object({ ...escalation.properties, role: string, task: string }),
  optional: ["earlier"] } as const;
function positiveInteger(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}
// A conversation awaits its worker while the customer has written something no reply or escalation has answered and
// no person has it. An agent reads and replies only then. A pending handover is not awaiting the worker: the deadline
// sweep routes it to a person.
function awaitsWorker(row: Conversation) {
  return row.state === "open" && !row.holder && !row.needsPerson && !row.handover &&
    row.messages.some(m => m.direction === "in" && m.asked === undefined);
}
function availableTo(row: Conversation | undefined, actor: Actor): row is Conversation {
  return !!row && row.state !== "resolved" && (row.state !== "with_person" || row.holder === actor.id);
}
function needsHandover(row: Conversation, policy: Config, holds: Map<string, boolean>, requests: number) {
  return !row.holder && (requests >= policy.threshold || holds.get(JSON.stringify([policy.seat, policy.task])));
}
function canResolve(row: Conversation, policy: Config, actor: Actor, timeout: boolean, now: Date) {
  if (timeout) return row.state === "waiting" && now.getTime() - row.updated >= policy.quietMs;
  return actor.kind === "person" || actor.kind === "agent";
}
type MessageUpdate = { id: string; message: string; action: string; value: string; revision: number };
type QueuedUpdate = { input: MessageUpdate; channel: string; expires: number };
const updateLifetime = 24 * 60 * 60_000;
const pendingUpdates: Projection<QueuedUpdate[]> = {
  init: () => [],
  apply(state, event) {
    const at = Date.parse(event.at);
    const live = state.some(entry => entry.expires <= at) ? state.filter(entry => entry.expires > at) : state;
    if (event.type !== "contact.updatequeued" && event.type !== "contact.updated") return live;
    const input = event.data as MessageUpdate;
    const channel = event.actor.id;
    const remaining = live.filter(entry => entry.channel !== channel || entry.input.id !== input.id ||
      entry.input.message !== input.message || entry.input.action !== input.action);
    if (event.type === "contact.updated") return remaining;
    return [...remaining, { input, channel, expires: at + updateLifetime }];
  },
};
function applyQueued(pending: QueuedUpdate[], id: string, channel: string, message: string | undefined, now: Date) {
  const matching = pending.filter(entry => entry.expires > now.getTime() && entry.channel === channel &&
    entry.input.id === id && entry.input.message === message);
  return matching.flatMap(entry => change("contact.updated", entry.input).events);
}
type EchoEvidence = { id: string; reply: number; external: string; release: boolean };
function echoTaskUpdate({ id, reply, external, release }: EchoEvidence) {
  const proof = "Reply " + reply + ": an echo with identical text was observed (" + external + "). Do not resend it.";
  const definitionOfDone = release ? proof : proof + " Continue the remaining handover.";
  return { id, routeUpdate: { closed: release, definitionOfDone } };
}
type RoutedTask = { id: string; item?: string; proofs: string[] };
function closeReminders(tasks: Iterable<RoutedTask>, id: string) {
  const reminders = Array.from(tasks).filter(task => task.item === "conversation:" + id &&
    task.id.startsWith("reminder-") && !task.proofs.length);
  return reminders.flatMap(task => updateRoutedTask(task.id, "The takeover reminder is no longer needed.", true));
}
const module = defineModule({
  name: "contact", projections: { desk, samples, paymentRequests, crm: crm.projections.conversations,
    tasks: work.projections.tasks, assignments: work.projections.assignments, pendingUpdates },
  events: {
    "contact.configured": [{ v: 1, schema: config }, { v: 2, schema: settingsSchema,
      upcast: data => ({ ...data as Config, threshold: Math.min((data as Config).threshold, 2),
        handoverMs: defaultHandoverMs }) },
      { v: 3, schema: qualitySettings, upcast: data => ({ ...qualityDefaults, ...data as Config }) }],
    "contact.holdset": [{ v: 1, schema: hold }, { v: 2, schema: { ...object({ ...hold.properties, reason: string }),
      optional: ["reason"] }, upcast: data => data }],
    "contact.graded": { v: 1, schema: gradeSchema },
    "contact.received": [{ v: 1, schema: legacyReceive }, { v: 2, schema: receive, upcast: upgradeReceived },
      { v: 3, schema: inbound, upcast: data => data }, { v: 4, schema: identified, upcast: data => data },
      { v: 5, schema: scoped, upcast: data => data }],
    "contact.followup": { v: 1, schema: object({ ...key, role: string, task: string }) },
    "contact.updated": { v: 1, schema: update },
    "contact.updatequeued": { v: 1, schema: update },
    "task.routeupdated": routedTaskUpdate,
    "contact.resendconfirmed": [{ v: 1, schema: object({ ...key, reply: number, external: string, release: flag }) },
      { v: 2, schema: routedTaskUpdate.schema, upcast: data => echoTaskUpdate(data as EchoEvidence) }],
    "contact.reminded": { v: 1, schema: object(key) },
    "contact.deliveryconfirmed": { v: 1, schema: object({ ...key, reply: number, release: flag }) },
    "contact.observed": { v: 1, schema: object({ ...receive.properties, sender: string, account: string,
      receivedAt: number, role: string, task: string }) },
    "contact.senderlinked": { v: 1, schema: object({ ...key, channel: string, sender: string, alias: string }) },
    "contact.deliveryrecorded": { v: 1, schema: delivery },
    "contact.undelivered": { v: 1, schema: delivery },
    "contact.delivered": { v: 1, schema: delivery },
    "contact.replied": { v: 1, schema: reply },
    "contact.escalated": [{ v: 1, schema: escalated }, { v: 2, schema: { ...object({ ...escalated.properties,
      timeout: flag }), optional: ["earlier", "timeout", "message", "asked"] }, upcast: data => data }],
    "task.routed": { v: 1, schema: object({ id: string, role: string, item: string, definitionOfDone: string }) },
    "contact.taken": { v: 1, schema: object(key) }, "contact.returned": { v: 1, schema: object(key) },
    "contact.resolved": { v: 1, schema: object({ ...key, timeout: flag }) },
  },
  commands: {
    "contact.configure": { schema: configuration, decide({ samples, desk, tasks }, { input, actor, id }) {
      const handoverMs = input.handoverMs ?? defaultHandoverMs;
      const threshold = input.threshold ?? 2;
      const names = [input.role, input.playbook, input.seat, input.task];
      if (actor.kind !== "person" || !names.every(s => s.trim()) || !positiveInteger(handoverMs) ||
          !positiveInteger(input.quietMs) || !positiveInteger(threshold) || threshold > 2) {
        return refuse("Expected a person and a valid contact policy.");
      }
      const quality = { ...qualityDefaults, ...input };
      if (![quality.sampleShare, quality.maxBadShare].every(n => n >= 0 && n <= 1) ||
          !Number.isSafeInteger(quality.qualityWindow) || quality.qualityWindow < 1) {
        return refuse("Invalid quality policy.");
      }
      const events = [{ type: "contact.configured", stream: "contact-policy:settings", v: 3,
        data: { ...quality, threshold, handoverMs } }];
      return checkQuality(events, samples.rows.values(), quality, desk, tasks, id);
    } },
    "contact.grade": { seatless: true, schema: gradeSchema, decide({ desk, samples, tasks }, { input, actor,
      principal, id }) {
      const sample = samples.rows.get(input.id);
      if (!principal || actor.kind === "person" || !sample || sample.grades[input.grader] ||
          !validVerdict(input.verdict)) return refuse("Expected a delegated grader and an outstanding grade.");
      if (input.grader === "model") {
        if (!input.model?.trim() || !/^[a-f0-9]{64}$/.test(input.recordingHash ?? ""))
          return refuse("Missing model provenance.");
      } else if (input.model !== undefined || input.recordingHash !== undefined)
        return refuse("Unexpected model provenance.");
      const events = change("contact.graded", input).events;
      const { task, seat } = sample.policy;
      const key = JSON.stringify([seat, task]);
      const policy = desk.policies.get(key)!;
      const updated = new Map(samples.rows).set(sample.id, withGrade(sample, input.grader, input.verdict, Infinity));
      return checkQuality(events, updated.values(), policy, desk, tasks, id);
    } },
    "contact.sethold": { schema: hold, decide({ desk: { policy } }, { actor, input }) {
      if (actor.kind !== "person" || policy?.seat !== input.seat || policy.task !== input.task)
        return refuse("Expected a person and the configured task.");
      return record("contact.holdset", "contact-policy:holds", input);
    } },
    "contact.receive": { schema: scoped, decide({ desk: { conversations }, crm, pendingUpdates },
      { actor, input }, { now }) {
      if (actor.kind !== "connector") return refuse("Expected a channel connector.");
      if (input.sender !== undefined && (input.channel !== actor.id || !input.sender.trim() ||
          !Number.isSafeInteger(input.receivedAt))) return refuse("Invalid channel sender.");
      if (!input.channel.trim() || !input.message.trim() || !input.text.trim()) return refuse("Invalid message.");
      if (crm.get(input.id)?.party !== input.customer) return refuse("Unknown customer conversation.");
      const row = conversations.get(input.id);
      if (row && (row.channel !== input.channel || row.account !== input.account))
        return refuse("Conversation belongs to another channel.");
      for (const other of conversations.values()) {
        if (other.channel !== input.channel || other.account !== input.account) continue;
        const prior = other.messages.find(m => m.direction === "in" && m.message === input.message);
        if (!prior) continue;
        if (other.id !== input.id || !isObject(prior.customerData) ||
            (!input.account && prior.customerData.text !== input.text))
          return refuse("message_conflict");
        const { id, channel, sender, alias } = input;
        if (sender && sender === other.sender && alias && !other.aliases?.includes(alias))
          return change("contact.senderlinked", { id, channel, sender, alias });
        return { events: [] };
      }
      const updates = applyQueued(pendingUpdates, input.id, actor.id, input.account && input.message, now);
      return { events: [{ type: "contact.received", stream: "contact:" + input.id, v: 5, data: input }, ...updates] };
    } },
    "contact.update": { schema: update, decide({ desk: { conversations }, pendingUpdates }, { input, actor }, { now }) {
      const row = conversations.get(input.id);
      const target = row?.messages.find(m => m.external === input.message);
      if (actor.kind !== "connector" || (row && row.channel !== actor.id))
        return refuse("Expected the channel connector.");
      if (!target) {
        const queued = pendingUpdates.find(entry => entry.expires > now.getTime() && entry.channel === actor.id &&
          entry.input.id === input.id && entry.input.message === input.message && entry.input.action === input.action);
        if (queued && queued.input.revision >= input.revision) return { events: [] };
        return change("contact.updatequeued", input);
      }
      const revisions = target.revisions as Record<string, number> | undefined;
      if ((revisions?.[input.action] ?? -1) >= input.revision) return { events: [] };
      return change("contact.updated", input);
    } },
    "contact.observe": { schema: object({ ...receive.properties, sender: string, account: string, receivedAt: number }),
      decide({ desk: { conversations, policy }, crm, tasks, pendingUpdates }, { input, actor, id }, { now }) {
        const row = conversations.get(input.id);
        if (!policy || actor.kind !== "connector" || input.channel !== actor.id ||
            crm.get(input.id)?.party !== input.customer ||
            (row && (row.channel !== actor.id || row.account !== input.account)))
          return refuse("Expected the conversation connector.");
        if (row?.messages.some(m => m.external === input.message)) return { events: [] };
        const task = row?.task ?? "handover-" + id;
        if (!row?.task && tasks.has(task)) return refuse("Task id already in use.");
        const role = row?.role ?? policy.role;
        const { events } = change("contact.observed", { ...input, role, task });
        events.push(...applyQueued(pendingUpdates, input.id, actor.id, input.message, now));
        if (!row?.task) events.push(...record("task.routed", "task:" + task, { id: task, role,
          item: "conversation:" + input.id, definitionOfDone: "Continue the conversation or hand it back." }).events);
        return { events };
      } },
    "contact.delivery": { schema: delivery, decide({ desk: { conversations, policy }, tasks, pendingUpdates },
      { actor, input, id }, { now }) {
      if (actor.kind !== "connector" || conversations.get(input.id)?.channel !== actor.id)
        return refuse("Expected the conversation connector.");
      if (input.status === "failed") {
        if (!input.reason) return refuse("Expected a delivery failure reason.");
        const { events } = change("contact.undelivered", input);
        const row = conversations.get(input.id)!;
        if (row.account && row.state !== "with_person" && policy) {
          const task = "handover-" + id;
          if (tasks.has(task)) return refuse("Task id already in use.");
          const role = policy.role;
          events.push(...change("contact.followup", { id: row.id, role, task }).events);
          const instruction = input.customerMustWrite ? "The customer must write first. " : "";
          events.push(...record("task.routed", "task:" + task, { id: task, role, item: "conversation:" + row.id,
            definitionOfDone: instruction + "Follow up on the undelivered reply (" + input.reason + ")." }).events);
        }
        return { events };
      }
      if (input.status === "delivered" || input.status === "read") return change("contact.delivered", input);
      const { events } = change("contact.deliveryrecorded", input);
      events.push(...applyQueued(pendingUpdates, input.id, actor.id, input.external, now));
      return { events };
    } },
    "contact.reply": { schema: reply, border: true, decide({ paymentRequests, desk: { conversations, policy, holds } },
      { input, actor }) {
      const row = conversations.get(input.id);
      if (!policy || !availableTo(row, actor) || !["agent", "person"].includes(actor.kind) ||
          !input.text.trim() || row.needsPerson || (row.handover && input.kind !== "handover")) {
        return refuse("Conversation unavailable for reply.");
      }
      if (actor.kind === "agent" && !awaitsWorker(row)) return refuse("Conversation is not awaiting this worker.");
      // Classify before expanding a link, so a refusal never says whether another conversation has one.
      const requests = requestCount(row, input);
      if (requests === undefined) return refuse("Classify every pending message consistently.");
      let text = input.text;
      if (text.includes("{checkout}")) {
        const open = [...paymentRequests.values()].filter(r => r.party === row.customer && r.remaining > 0);
        if (open.length !== 1 || !open[0].url) return refuse("Expected one open payment request with a checkout link.");
        text = text.replaceAll("{checkout}", () => open[0].url!);
      }
      if (mentionsForeignCheckout(text, row.customer, paymentRequests.values())) {
        return refuse("Payment link belongs to another customer.");
      }
      if (input.kind !== "handover" && needsHandover(row, policy, holds, requests)) return refuse("Handover required.");
      return change("contact.replied", { ...input, text });
    } },
    "contact.escalate": { seatless: true, schema: escalationCommand, decide({ desk: { conversations, policy, holds },
      tasks }, { input, id, actor }, { now }) {
      const row = conversations.get(input.id);
      if (!policy || !row || row.state === "resolved")
        return refuse("Conversation unavailable for escalation.");
      if (input.timeout === true && Object.keys(input).length === 2) return sweep(row, policy, holds, tasks, id, now);
      if (row.state === "with_person" || input.timeout !== undefined || !["agent", "person"].includes(actor.kind) ||
          input.message === undefined || input.asked === undefined || !input.reason)
        return refuse("Expected a classified escalation.");
      const requests = requestCount(row, { ...input, message: input.message, asked: input.asked });
      if (requests === undefined) return refuse("Classify every pending message consistently.");
      const forced = requests >= policy.threshold;
      const held = !!holds.get(JSON.stringify([policy.seat, policy.task]));
      if (forced !== (input.reason === "customer_asked") || (!forced && held !== (input.reason === "quality_hold")))
        return refuse("Escalation reason differs from the recorded case.");
      return routeHandover(row, policy.role, tasks, id, { ...input, reason: input.reason });
    } },
    "contact.takeover": { schema: object({ ...key, assignment: string }), decide({ desk: { conversations },
      assignments, tasks }, { actor, input }) {
      const row = conversations.get(input.id), assignment = assignments.get(input.assignment);
      const task = assignment && tasks.get(assignment.task);
      if (actor.kind !== "person" || row?.state !== "with_person" || row.holder || !assignment ||
          assignment.assignee !== actor.id || !task || task.item !== "conversation:" + row.id ||
          task.role !== row.role || task.proofs.length || !["confirmed", "started"].includes(assignment.state)) {
        return refuse("Expected the assigned person.");
      }
      const { events } = change("contact.taken", { id: input.id });
      events.push(...closeReminders(tasks.values(), row.id));
      return { events };
    } },
    "contact.handback": { schema: object(key), decide({ desk: { conversations } }, { actor, input }) {
      if (actor.kind !== "person" || conversations.get(input.id)?.holder !== actor.id)
        return refuse("Expected the conversation holder.");
      return change("contact.returned", input);
    } },
    "contact.resolve": { schema: { ...object({ ...key, timeout: flag }), optional: ["timeout"] }, decide({ desk: {
      conversations, policy, holds }, tasks }, { input, actor, id }, { now }) {
      const row = conversations.get(input.id);
      if (input.timeout && row?.pendingSince !== undefined && policy) return sweep(row, policy, holds, tasks, id, now);
      if (!policy || !availableTo(row, actor) || row.needsPerson || row.handover ||
          needsHandover(row, policy, holds, row.asks - row.handledAsks)) {
        return refuse("Conversation unavailable for resolution.");
      }
      const unclassified = row.messages.some(m => m.direction === "in" && m.asked === undefined);
      if ((actor.kind !== "person" || input.timeout) && unclassified) {
        return refuse("Classify every inbound before resolving.");
      }
      if (!canResolve(row, policy, actor, !!input.timeout, now)) return refuse("Resolution unavailable.");
      const { events } = change("contact.resolved", { ...input, timeout: input.timeout ?? false });
      events.push(...closeReminders(tasks.values(), row.id));
      return { events };
    } },
  },
});
const deliveryRoute = module.routes.get("contact.delivery")!;
module.routes.set("contact.delivery", { ...deliveryRoute, run(space, command, approved) {
  const { id, reply, status, external } = command.input as { id: string; reply: number; status: string; external?: string };
  const history = space.read({ stream: "contact:" + id });
  if (!history.some(e => e.type === "contact.replied" && e.seq === reply)) return refuse("Unknown reply.");
  const duplicate = history.some(e => {
    const d = e.data as { reply?: number; status?: string; external?: string };
    return d.reply === reply && d.status === status && d.external === external;
  });
  if (duplicate && command.actor.kind === "connector" && history.some(e =>
    e.type === "contact.received" && (e.data as { channel: string }).channel === command.actor.id)) return { events: [] };
  const result = deliveryRoute.run(space, command, approved);
  if (status !== "echoed" || !external || !("events" in result)) return result;
  const failure = history.find(e => {
    const d = e.data as { reply?: number; reason?: string };
    return e.type === "contact.undelivered" && d.reply === reply && d.reason === "delivery_unknown";
  });
  if (!failure) return result;
  const followup = history.find(e => e.type === "contact.followup" && e.command === failure.command);
  const task = (followup?.data as { task: string } | undefined)?.task;
  // A customer or a person may have acted since the attempt. Keep their handover available.
  const assigned = task && [...rebuild(space, work.projections.assignments).values()].some(a =>
    a.task === task && ["proposed", "confirmed", "started"].includes(a.state));
  const release = !!task && !assigned && !history.some(e => e.seq > reply && e.seq !== failure.seq &&
    ["contact.received", "contact.replied", "contact.observed", "contact.taken", "contact.returned",
      "contact.resolved", "contact.escalated", "contact.undelivered"].includes(e.type));
  const events = [...result.events, ...change("contact.deliveryconfirmed", { id, reply, release }).events];
  if (task) {
    const data = echoTaskUpdate({ id: task, reply, external, release });
    events.push(...record("task.routeupdated", "task:" + task, data).events);
  }
  return { events };
} });
const configure = module.routes.get("contact.configure")!;
module.routes.set("contact.configure", { ...configure, run(space, command, approved) {
  const { seat, task, role, playbook } = command.input as Config;
  const definition = space.read({ stream: "seat:" + seat })[0]?.data as { tasks: { type: string;
    alternatives?: string[] }[] } | undefined;
  if (!definition?.tasks.some(t => t.type === task && [task, ...t.alternatives ?? []].includes("contact.reply")) ||
      !kernelRecords(space).role(role) || !readPage(space, playbook, command.actor, command.principal)) {
    return refuse("Unknown seat task, role or playbook.");
  }
  return configure.run(space, command, approved);
} });
const replyRoute = module.routes.get("contact.reply")!;
module.routes.set("contact.reply", { ...replyRoute, run(space, command, approved) {
  const { kind, sources } = command.input as { kind: string; sources?: { id: string; version: number }[] };
  const settings = rebuild(space, policy);
  if (kind === "answer") {
    if (!settings || !sources?.length) return refuse("Expected a readable current playbook source.");
    for (const source of sources) {
      let page = readPage(space, source.id, command.actor, command.principal);
      if (page?.history.at(-1)?.version !== source.version)
        return refuse("Expected a readable current playbook source.");
      let id = source.id;
      while (page && id !== settings.playbook && page.parent !== undefined) {
        id = page.parent;
        page = readPage(space, id, command.actor, command.principal);
      }
      if (!page || id !== settings.playbook) return refuse("Expected a readable current playbook source.");
    }
  }
  const outcome = replyRoute.run(space, command, approved);
  if (approved && "events" in outcome && !("held" in outcome)) {
    // The person approved the preview they were shown; a different link at release needs a new approval.
    const held = space.read({ stream: "gate:" + command.id }).find(e => e.type === "gate.held");
    if (held && command.actor.kind === "person" && space.read({ stream: "contact:" + (command.input as {id:string}).id, afterSeq: held.seq })
      .some(e => ["contact.returned", "contact.taken", "contact.resolved"].includes(e.type))) return refuse("Conversation ownership changed.");
    const shown = (held?.data as { display?: { text: string } } | undefined)?.display?.text;
    const sent = (outcome.events.find(e => e.type === "contact.replied")?.data as { text?: string } | undefined)?.text;
    if (shown !== undefined && sent !== shown) return refuse("The checkout link changed since approval was requested.");
  }
  if ("held" in outcome && (command.input as { text: string }).text.includes("{checkout}")) {
    const { text } = outcome.events[0].data as { text: string };
    return { ...outcome, display: { text } };
  }
  return outcome;
} });
function seatHolder(space: Space, seat: string) {
  return (space.read({ stream: "seat:" + seat })[0]?.data as { holder?: string } | undefined)?.holder;
}
const gradeRoute = module.routes.get("contact.grade")!;
module.routes.set("contact.grade", { ...gradeRoute, run(space, command, approved) {
  const sample = rebuild(space, samples).rows.get((command.input as { id: string }).id);
  if (sample && seatHolder(space, sample.policy.seat) === command.actor.id)
    return refuse("Expected an independent grader.");
  return gradeRoute.run(space, command, approved);
} });
// Escalation runs outside every seat, so a classified escalation by an agent comes only from the
// configured seat's holder: another agent could otherwise record what the customer asked for.
// The timeout check stays open to any authorized caller; it only ever moves a customer to a person.
const escalateRoute = module.routes.get("contact.escalate")!;
module.routes.set("contact.escalate", { ...escalateRoute, run(space, command, approved) {
  const input = command.input as { timeout?: unknown };
  if (command.actor.kind === "agent" && input.timeout !== true) {
    const settings = rebuild(space, policy);
    const holder = settings && seatHolder(space, settings.seat);
    if (holder !== command.actor.id) return refuse("Expected the contact seat's holder.");
  }
  return escalateRoute.run(space, command, approved);
} });
const takeover = module.routes.get("contact.takeover")!;
module.routes.set("contact.takeover", { ...takeover, run(space, command, approved) {
  const row = rebuild(space, conversations).get((command.input as { id: string }).id);
  if (!row?.role || !kernelRecords(space).identity(command.actor.id)?.roles.includes(row.role))
    return refuse("Expected a member of the handover role.");
  return takeover.run(space, command, approved);
} });
const queries = new Map<string, ProjectionQuery>();
queries.set("contact.conversation", { schema: object(key), permission: "contact.conversation", outputSchema: {},
  subject: input => ({ module: "contact", id: String(input.id) }),
  run: (space, input) => rebuild(space, conversations).get(String(input.id)) ?? null });
queries.set("contact.queue", { schema: object({}), permission: "contact.queue", outputSchema: { type: "array" },
  run(space) {
    const { conversations, policy, holds } = rebuild(space, desk);
    const now = space.now().getTime();
    return [...conversations.values()].filter(c => c.state !== "resolved").map(row => ({
      id: row.id, state: row.state, ...(row.customerMustWrite && { customerMustWrite: true }),
      ...(row.wroteAgainAt !== undefined && { wroteAgainAgeMs: Math.max(0, now - row.wroteAgainAt) }),
      ...(row.reminderSince !== undefined && { pending: { reason: "customer_wrote_again",
        ageMs: Math.max(0, now - row.reminderSince) } }),
      ...(row.task && { task: row.task }), ...(row.holder && { holder: row.holder }),
      ...(row.pendingSince !== undefined && { pending: { reason: pendingReason(row, policy, holds), ageMs: Math.max(0,
        now - row.pendingSince) } }),
    }));
  } });
function evidence(space: Space, sample: Sample, actor: Actor, principal: string | null) {
  const { id, messages, escalations, policy, seq, grades } = sample;
  const pages = [];
  let complete = true;
  const refs = new Map<string, { id: string; version: number }>();
  for (const message of messages) {
    if (message.kind !== "answer" || message.direction !== "out") continue;
    for (const ref of (message.sources ?? []) as { id: string; version: number }[]) {
      refs.set(JSON.stringify(ref), ref);
    }
  }
  // A no-answer handover has no citation. Recover its playbook at the point of handover.
  if (escalations.at(-1) === "no_answer") {
    const historical = rebuild(space, knowledge.projections.pages, { throughSeq: seq });
    for (const [id, page] of historical) {
      let ancestor: string | undefined = id;
      while (ancestor && ancestor !== policy.playbook) ancestor = historical.get(ancestor)?.parent;
      if (!ancestor) continue;
      const ref = { id, version: page.history.at(-1)!.version };
      refs.set(JSON.stringify(ref), ref);
    }
  }
  for (const ref of refs.values()) {
    const current = readPage(space, ref.id, actor, principal);
    const revision = current?.history.find(r => r.version === ref.version);
    if (!revision) { complete = false; continue; }
    pages.push({ ...ref, body: revision.body, changed: current!.history.at(-1)!.version !== ref.version });
  }
  return { id, messages, escalations, pages, complete,
    pending: (["rule", "model"] as const).filter(kind => !grades[kind]) };
}
queries.set("contact.samples", {
  schema: { ...object({ grader: gradeSchema.properties.grader }), optional: ["grader"] },
  permission: "contact.samples", outputSchema: { type: "array" },
  run(space, input, actor, principal) {
    return space.readTransaction(() => [...rebuild(space, samples).rows.values()]
      .filter(s => input.grader ? !s.grades[input.grader as Kind] : !s.grades.rule || !s.grades.model)
      .map(s => evidence(space, s, actor, principal)));
  } });
queries.set("contact.report", { schema: object({}), permission: "contact.report", outputSchema: { type: "object" },
  run(space) {
  const states = { open: 0, waiting: 0, with_person: 0, resolved: 0 };
  const escalations = Object.fromEntries(reasons.map(reason => [reason, 0]));
  let waitingMs = 0, sweepEscalations = 0;
  const now = space.now().getTime();
  const state = rebuild(space, desk);
  for (const row of state.conversations.values()) {
    states[row.state]++;
    sweepEscalations += row.sweepEscalations ?? 0;
    for (const reason of row.escalations) escalations[reason]!++;
    waitingMs += row.waitMs + (row.state === "open" ? Math.max(0, now - row.waitingSince) : 0);
  }
  const graded = rebuild(space, samples).rows;
  const quality = [...state.policies].map(([key, policy]) => {
    const { ids, ...counts } = windowReport(graded.values(), policy, state.lifts.get(key));
    return { seat: policy.seat, task: policy.task, held: !!state.holds.get(key), ...counts };
  });
  return { states, escalations, sweepEscalations, waitingMs, quality };
} });
function agentMayRead(space: Space, actor: Actor, principal: string | null, id: string) {
  const settings = rebuild(space, policy);
  const row = rebuild(space, conversations).get(id);
  if (!settings || !row || !awaitsWorker(row)) return false;
  return mandatePermitsField(space, actor.id, principal, { seat: settings.seat, task: settings.task,
    type: "contact.reply", field: "id", value: id });
}
export const contact = { ...module, agentMayRead, awaitsWorker, projections: { conversations, policy, holds, samples }, queries };
