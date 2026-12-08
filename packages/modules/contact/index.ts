import { defineModule, isObject, kernelRecords, rebuild, type Projection, type ProjectionQuery } from "@singularity/kernel";
import { crm } from "../crm";
import { notElapsed } from "./deadline";
import { work } from "../work";
import { readPage } from "../knowledge";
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
// Retain the historical schema so existing logs still validate before projection.
const legacyReceive = { ...object({ ...receive.properties, values: { type: "json" } }), optional: ["values"] } as const;
function upgradeReceived(data: unknown) {
  if (!isObject(data)) throw new Error("Invalid historical contact message");
  const { id, channel, customer, message, text } = data;
  return { id, channel, customer, message, text };
}
const reply = { ...object({ ...latest, kind: { type: "enum", values: ["answer", "question", "handover", "closing"] },
  text: string, sources: { type: "array", items: object({ id: string, version: number }) } }), optional: ["sources", "earlier"] } as const;
const escalation = { ...object({ ...latest, reason: { type: "enum", values: reasons } }), optional: ["earlier"] } as const;
const hold = object({ seat: string, task: string, held: flag });
const config = object({ seat: string, task: string, role: string, playbook: string, threshold: number, quietMs: number });
const defaultHandoverMs = 15 * 60_000;
type Config = { seat: string; task: string; role: string; playbook: string; threshold: number; quietMs: number; handoverMs: number };
type State = "open" | "waiting" | "with_person" | "resolved";
type Reason = typeof reasons[number];
interface Conversation {
  id: string; channel: string; customer: string; state: State; message: string; asks: number; handledAsks: number; windowStart: number; asked?: boolean;
  pendingSince?: number; sweepEscalations?: number;
  holder?: string; task?: string; role?: string; updated: number; waitingSince: number; waitMs: number;
  escalations: Reason[]; messages: Record<string, unknown>[]; handover: boolean;
}
const conversations: Projection<Map<string, Conversation>> = {
  init: () => new Map(),
  apply(state, event) {
    if (!["contact.received", "contact.replied", "contact.escalated", "contact.taken", "contact.returned", "contact.resolved"].includes(event.type)) return state;
    const data = event.data as Conversation & Turn & { text: string; kind: string; reason: Reason; timeout?: boolean };
    const at = Date.parse(event.at);
    const previous = state.get(data.id);
    const row: Conversation = previous ? { ...previous } : { id: data.id, customer: data.customer, channel: data.channel,
      state: "open", message: "", asks: 0, handledAsks: 0, windowStart: 0, waitMs: 0, waitingSince: at, updated: at, escalations: [], messages: [], handover: false };
    if (event.type === "contact.received") {
      if (row.state !== "with_person") row.state = "open";
      row.message = data.message;
      delete row.asked;
      row.messages = [...row.messages, { direction: "in", message: data.message, at: event.at, customerData: { text: data.text } }];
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
        return { ...m, asked };
      });
      row.asked = data.asked;
    }
    if (event.type === "contact.replied") {
      row.messages = [...row.messages, { ...event.data as object, direction: "out", at: event.at }];
      row.handover = data.kind === "handover" && !row.holder;
      if (row.state !== "with_person") row.state = "waiting";
    }
    if (event.type === "contact.escalated") {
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
  if (row.handover || holds.get(JSON.stringify([policy.seat, policy.task])) ||
      row.messages.some(m => m.direction === "in" && m.asked === undefined)) return "no_answer";
}

interface Desk { conversations: Map<string, Conversation>; policy?: Config; holds: Map<string, boolean> }
const desk: Projection<Desk> = {
  init: () => ({ conversations: new Map(), holds: new Map() }),
  apply(state, event) {
    const settings = policy.apply(state.policy, event);
    const quality = holds.apply(state.holds, event);
    const rows = conversations.apply(state.conversations, event);
    const policyChanged = settings !== state.policy || quality !== state.holds;
    if (!policyChanged && rows === state.conversations) return state;
    const next = rows === state.conversations ? new Map(rows) : rows;
    const affected = policyChanged ? rows.values() : [rows.get((event.data as { id: string }).id)!];
    for (const row of affected) {
      const since = pendingReason(row, settings, quality) ? row.pendingSince ?? Date.parse(event.at) : undefined;
      if (since !== row.pendingSince) next.set(row.id, { ...row, pendingSince: since });
    }
    return { conversations: next, policy: settings, holds: quality };
  },
};
function routeHandover(row: Conversation, role: string, tasks: ReadonlyMap<string, unknown>, commandId: string,
  input: { reason: Reason; timeout?: boolean; message?: string; asked?: boolean; earlier?: Assessment[] }) {
  const task = "handover-" + commandId;
  if (tasks.has(task)) return refuse("Task id already in use.");
  return { events: [{ type: "contact.escalated", v: 2, stream: "contact:" + row.id, data: { ...input, id: row.id, role, task } },
    ...record("task.routed", "task:" + task, { id: task, role, item: "conversation:" + row.id,
      definitionOfDone: (row.handover ? "" : "Tell the customer a person will follow up. ") + "Follow up with the customer and resolve or return the conversation." }).events] };
}
function sweep(row: Conversation, policy: Config, holds: Map<string, boolean>, tasks: ReadonlyMap<string, unknown>, id: string, now: Date) {
  const reason = pendingReason(row, policy, holds);
  if (!reason || row.pendingSince === undefined || now.getTime() - row.pendingSince < policy.handoverMs) return refuse(notElapsed);
  return routeHandover(row, policy.role, tasks, id, { reason, timeout: true });
}
const settingsSchema = object({ ...config.properties, handoverMs: number });
const configuration = { ...settingsSchema, optional: ["threshold", "handoverMs"] } as const;
const escalationCommand = { ...object({ ...escalation.properties, timeout: flag }), optional: ["message", "asked", "reason", "earlier", "timeout"] } as const;
const escalated = { ...object({ ...escalation.properties, role: string, task: string }), optional: ["earlier"] } as const;
const module = defineModule({
  name: "contact", projections: { desk, crm: crm.projections.conversations, tasks: work.projections.tasks, assignments: work.projections.assignments },
  events: {
    "contact.configured": [{ v: 1, schema: config }, { v: 2, schema: settingsSchema, upcast: data => ({ ...data as Config, threshold: Math.min((data as Config).threshold, 2), handoverMs: defaultHandoverMs }) }], "contact.holdset": { v: 1, schema: hold },
    "contact.received": [{ v: 1, schema: legacyReceive }, { v: 2, schema: receive, upcast: upgradeReceived }],
    "contact.replied": { v: 1, schema: reply },
    "contact.escalated": [{ v: 1, schema: escalated }, { v: 2, schema: { ...object({ ...escalated.properties, timeout: flag }), optional: ["earlier", "timeout", "message", "asked"] }, upcast: data => data }],
    "task.routed": { v: 1, schema: object({ id: string, role: string, item: string, definitionOfDone: string }) },
    "contact.taken": { v: 1, schema: object(key) }, "contact.returned": { v: 1, schema: object(key) },
    "contact.resolved": { v: 1, schema: object({ ...key, timeout: flag }) },
  },
  commands: {
    "contact.configure": { schema: configuration, decide(_, { input, actor }) {
      const handoverMs = input.handoverMs ?? defaultHandoverMs;
      const threshold = input.threshold ?? 2;
      if (!Number.isSafeInteger(handoverMs) || handoverMs < 1 || actor.kind !== "person" || !Number.isSafeInteger(threshold) || threshold < 1 || threshold > 2 || !Number.isSafeInteger(input.quietMs) || input.quietMs < 1 ||
          ![input.role, input.playbook, input.seat, input.task].every(s => s.trim())) return refuse("Expected a person and a valid contact policy.");
      return { events: [{ type: "contact.configured", stream: "contact-policy:settings", v: 2, data: { ...input, threshold, handoverMs } }] };
    } },
    "contact.sethold": { schema: hold, decide({ desk: { policy } }, { actor, input }) {
      if (actor.kind !== "person" || policy?.seat !== input.seat || policy.task !== input.task) return refuse("Expected a person and the configured task.");
      return record("contact.holdset", "contact-policy:holds", input);
    } },
    "contact.receive": { schema: receive, decide({ desk: { conversations }, crm }, { actor, input }) {
      if (actor.kind !== "connector") return refuse("Expected a channel connector.");
      if (!input.channel.trim() || !input.message.trim() || !input.text.trim()) return refuse("Invalid message.");
      if (crm.get(input.id)?.party !== input.customer) return refuse("Unknown customer conversation.");
      const row = conversations.get(input.id);
      if (row && row.channel !== input.channel) return refuse("Conversation belongs to another channel.");
      for (const other of conversations.values()) {
        if (other.channel !== input.channel) continue;
        const prior = other.messages.find(m => m.direction === "in" && m.message === input.message);
        if (!prior) continue;
        if (other.id !== input.id || !isObject(prior.customerData) || prior.customerData.text !== input.text) return refuse("message_conflict");
        return { events: [] };
      }
      const { id, channel, customer, message, text } = input;
      return { events: [{ type: "contact.received", stream: "contact:" + id, v: 2, data: { id, channel, customer, message, text } }] };
    } },
    "contact.reply": { schema: reply, border: true, decide({ desk: { conversations, policy, holds } }, { input, actor }) {
      const row = conversations.get(input.id);
      if (!policy || !row || row.state === "resolved" || !["agent", "person"].includes(actor.kind) || !input.text.trim() ||
          (row.state === "with_person" && row.holder !== actor.id) || (row.handover && input.kind !== "handover")) return refuse("Conversation unavailable for reply.");
      const requests = requestCount(row, input);
      if (requests === undefined) return refuse("Classify every pending message consistently.");
      if (!row.holder && input.kind !== "handover" && (requests >= policy.threshold ||
          holds.get(JSON.stringify([policy.seat, policy.task])))) return refuse("Handover required.");
      return change("contact.replied", input);
    } },
    "contact.escalate": { seatless: true, schema: escalationCommand, decide({ desk: { conversations, policy, holds }, tasks }, { input, id, actor }, { now }) {
      const row = conversations.get(input.id);
      if (!policy || !row || row.state === "resolved" || row.state === "with_person") return refuse("Conversation unavailable for escalation.");
      if (input.timeout === true && Object.keys(input).length === 2) return sweep(row, policy, holds, tasks, id, now);
      if (input.timeout !== undefined || !["agent","person"].includes(actor.kind) || input.message === undefined || input.asked === undefined || !input.reason) return refuse("Expected a classified escalation.");
      const requests = requestCount(row, { ...input, message: input.message, asked: input.asked });
      if (requests === undefined) return refuse("Classify every pending message consistently.");
      const forced = requests >= policy.threshold;
      const held = !!holds.get(JSON.stringify([policy.seat, policy.task]));
      if (forced !== (input.reason === "customer_asked") || (!forced && held !== (input.reason === "quality_hold"))) return refuse("Escalation reason differs from the recorded case.");
      return routeHandover(row, policy.role, tasks, id, { ...input, reason: input.reason });
    } },
    "contact.takeover": { schema: object({ ...key, assignment: string }), decide({ desk: { conversations }, assignments }, { actor, input }) {
      const row = conversations.get(input.id), assignment = assignments.get(input.assignment);
      if (actor.kind !== "person" || row?.state !== "with_person" || row.holder || !assignment || assignment.assignee !== actor.id ||
          assignment.task !== row.task || !["confirmed","started"].includes(assignment.state)) return refuse("Expected the assigned person.");
      return change("contact.taken", { id: input.id });
    } },
    "contact.handback": { schema: object(key), decide({ desk: { conversations } }, { actor, input }) {
      if (actor.kind !== "person" || conversations.get(input.id)?.holder !== actor.id) return refuse("Expected the conversation holder.");
      return change("contact.returned", input);
    } },
    "contact.resolve": { schema: { ...object({ ...key, timeout: flag }), optional: ["timeout"] }, decide({ desk: { conversations, policy, holds }, tasks }, { input, actor, id }, { now }) {
      const row = conversations.get(input.id);
      if (input.timeout && row?.pendingSince !== undefined && policy) return sweep(row, policy, holds, tasks, id, now);
      if (!row || !policy || row.state === "resolved" || row.handover || (row.state === "with_person" && row.holder !== actor.id) ||
          (!row.holder && (row.asks - row.handledAsks >= policy.threshold || holds.get(JSON.stringify([policy.seat, policy.task]))))) return refuse("Conversation unavailable for resolution.");
      if ((actor.kind !== "person" || input.timeout) && row.messages.some(m => m.direction === "in" && m.asked === undefined)) return refuse("Classify every inbound before resolving.");
      if (input.timeout ? row.state !== "waiting" || now.getTime() - row.updated < policy.quietMs : !["person","agent"].includes(actor.kind)) return refuse("Resolution unavailable.");
      return change("contact.resolved", { ...input, timeout: input.timeout ?? false });
    } },
  },
});
const configure = module.routes.get("contact.configure")!;
module.routes.set("contact.configure", { ...configure, run(space, command, approved) {
  const { seat, task, role, playbook } = command.input as Config;
  const definition = space.read({ stream: "seat:" + seat })[0]?.data as { tasks: { type: string; alternatives?: string[] }[] } | undefined;
  if (!definition?.tasks.some(t => t.type === task && [task, ...t.alternatives ?? []].includes("contact.reply")) ||
      !kernelRecords(space).role(role) || !readPage(space, playbook, command.actor, command.principal)) return refuse("Unknown seat task, role or playbook.");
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
      if (page?.history.at(-1)?.version !== source.version) return refuse("Expected a readable current playbook source.");
      let id = source.id;
      while (page && id !== settings.playbook && page.parent !== undefined) {
        id = page.parent;
        page = readPage(space, id, command.actor, command.principal);
      }
      if (!page || id !== settings.playbook) return refuse("Expected a readable current playbook source.");
    }
  }
  return replyRoute.run(space, command, approved);
} });
// Escalation runs outside every seat, so a classified escalation by an agent comes only from the
// configured seat's holder: another agent could otherwise record what the customer asked for.
// The timeout check stays open to any authorized caller; it only ever moves a customer to a person.
const escalateRoute = module.routes.get("contact.escalate")!;
module.routes.set("contact.escalate", { ...escalateRoute, run(space, command, approved) {
  const input = command.input as { timeout?: unknown };
  if (command.actor.kind === "agent" && input.timeout !== true) {
    const settings = rebuild(space, policy);
    const holder = settings && (space.read({ stream: "seat:" + settings.seat })[0]?.data as { holder?: string } | undefined)?.holder;
    if (holder !== command.actor.id) return refuse("Expected the contact seat's holder.");
  }
  return escalateRoute.run(space, command, approved);
} });
const takeover = module.routes.get("contact.takeover")!;
module.routes.set("contact.takeover", { ...takeover, run(space, command, approved) {
  const row = rebuild(space, conversations).get((command.input as { id: string }).id);
  if (!row?.role || !kernelRecords(space).identity(command.actor.id)?.roles.includes(row.role)) return refuse("Expected a member of the handover role.");
  return takeover.run(space, command, approved);
} });
const queries = new Map<string, ProjectionQuery>();
queries.set("contact.conversation", { schema: object(key), permission: "contact.conversation", outputSchema: {},
  run: (space, input) => rebuild(space, conversations).get(String(input.id)) ?? null });
queries.set("contact.queue", { schema: object({}), permission: "contact.queue", outputSchema: { type: "array" },
  run(space) {
    const { conversations, policy, holds } = rebuild(space, desk);
    const now = space.now().getTime();
    return [...conversations.values()].filter(c => c.state !== "resolved").map(row => ({
      id: row.id, state: row.state, ...(row.task && { task: row.task }), ...(row.holder && { holder: row.holder }),
      ...(row.pendingSince !== undefined && { pending: { reason: pendingReason(row, policy, holds), ageMs: Math.max(0, now - row.pendingSince) } }),
    }));
  } });
queries.set("contact.report", { schema: object({}), permission: "contact.report", outputSchema: { type: "object" }, run(space) {
  const states = { open: 0, waiting: 0, with_person: 0, resolved: 0 };
  const escalations = Object.fromEntries(reasons.map(reason => [reason, 0]));
  let waitingMs = 0, sweepEscalations = 0;
  const now = space.now().getTime();
  for (const row of rebuild(space, conversations).values()) {
    states[row.state]++;
    sweepEscalations += row.sweepEscalations ?? 0;
    for (const reason of row.escalations) escalations[reason]!++;
    waitingMs += row.waitMs + (row.state === "open" ? Math.max(0, now - row.waitingSince) : 0);
  }
  return { states, escalations, sweepEscalations, waitingMs };
} });
export const contact = { ...module, projections: { conversations, policy, holds }, queries };
