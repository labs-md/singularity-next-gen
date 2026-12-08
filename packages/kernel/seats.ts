import { canonicalJson, type Schema } from "./json";
import type { Command, ModuleRoute } from "./modules";
import type { CommandResult } from "./intake";
import { intentStream, type kernelRecords } from "./records";
import type { Event, Space } from "./space";

const string = { type: "string" } as const;
const number = { type: "number" } as const;
const flag = { type: "boolean" } as const;
const json = { type: "json" } as const;
const strings = { type: "array", items: string } as const;
const task = { type: "object", properties: { type: string, mode: { type: "enum", values: ["manual", "shadow"] }, streams: strings, streamPrefixes: strings, alternatives: strings }, optional: ["streams", "streamPrefixes", "alternatives"] } as const;
const definition = { id: string, area: string, intents: strings, budget: number, holder: string,
  tasks: { type: "array", items: task }, minCases: number, minAgreement: number } as const;
const policy = { activation: { type: "enum", values: ["shadow", "report"] }, uncovered: { type: "enum", values: ["hold", "refuse"] } } as const;
const reportSchema = { type: "object", properties: { address: string, sha256: string } } as const;
const selection = { id: string, task: string };
const narrowing = { ...selection, streams: strings, streamPrefixes: strings };
export const seatCommands = new Map<string, Schema>([
  ["seat.create", { type: "object", properties: { ...definition, ...policy }, optional: ["minCases", "minAgreement", "activation", "uncovered"] }],
  ["seat.narrow", { type: "object", properties: narrowing }],
  ["seat.close", { type: "object", properties: { ...selection, caseId: string, reason: string } }],
  ["seat.shadow", { type: "object", properties: selection }],
  ["seat.activate", { type: "object", properties: { ...selection, report: reportSchema }, optional: ["report"] }],
]);
export const seatV2 = {
  "seat.created": { type: "object", properties: { ...definition, ...policy }, optional: ["activation", "uncovered"] },
  "seat.activated": { type: "object", properties: { ...selection, report: reportSchema }, optional: ["report"] },
} satisfies Record<string, Schema>;
export const seatFields = {
  "seat.narrowed": narrowing,
  "seat.used": { task: string }, "seat.created": definition, "seat.bound": selection, "seat.shadowed": selection, "seat.activated": selection,
  "shadow.proposed": { task: string, caseId: string, proposal: json, border: flag },
  "shadow.closed": { ...selection, caseId: string, reason: string },
  "shadow.compared": { task: string, caseId: string, matched: flag, differences: json, wrongBorder: flag },
};
export type SeatDefinition = { activation?: "report" | "shadow"; uncovered?: "hold" | "refuse"; id: string; area: string; holder: string; intents: string[]; budget: number;
  tasks: { type: string; alternatives?: string[]; streams?: string[]; streamPrefixes?: string[]; mode: "manual" | "shadow" }[]; minCases: number; minAgreement: number };
function commandTypes(task: SeatDefinition["tasks"][number]) {
  return [task.type, ...(task.alternatives ?? [])];
}
function taskMayHold(task: SeatDefinition["tasks"][number], routes: ReadonlyMap<string, { route: ModuleRoute }>) {
  return commandTypes(task).some(type => routes.get(type)?.route.mayHold !== false);
}
export const reservedStream = /^(identity|role|delegation|intent|gate|credential|seat|seat-binding|mandate):/;
type StreamClaims = { streams?: string[]; streamPrefixes?: string[] };
function claims(task: StreamClaims) {
  return [
    ...(task.streams ?? []).map(name => ({ name, prefix: false })),
    ...(task.streamPrefixes ?? []).map(name => ({ name, prefix: true })),
  ];
}
type Claim = ReturnType<typeof claims>[number];
function covers(claim: Claim, stream: string) {
  return claim.prefix ? stream.startsWith(claim.name) : stream === claim.name;
}
function currentClaims(task: SeatDefinition["tasks"][number], changes: Event[]) {
  const latest = changes.findLast(e => (e.data as { task: string }).task === task.type);
  return claims(latest ? latest.data as StreamClaims : task);
}
function validateClaims(next: Claim[], existing: Claim[]) {
  for (const claim of next) {
    if (!claim.name.trim() || reservedStream.test(claim.name) || (claim.prefix && (!claim.name.endsWith(":") || !claim.name.slice(0, -1).trim()))) {
      return invalid("Expected a module stream or a prefix ending in a colon.");
    }
    if (existing.some(other => covers(other, claim.name) || covers(claim, other.name))) return invalid("Stream ownership overlaps another claim.");
    existing.push(claim);
  }
}
type SeatInput = Omit<SeatDefinition, "minCases" | "minAgreement"> & { minCases?: number; minAgreement?: number };
type Case = { caseId: string };
const binding = (holder: string, task: string) => "seat-binding:" + JSON.stringify([holder, task]);
function invalid(message: string): CommandResult { return { status: "refused", code: "invalid_input", message }; }
function budgetPeriod(space: Space) {
  const today = space.now().toISOString().slice(0, 10);
  const latest = space.read({ afterSeq: Math.max(0, space.head() - 1) })[0]?.at.slice(0, 10);
  return latest && latest > today ? latest : today;
}
function usage(events: Event[], period: string) {
  return events.filter(e => (e.type === "shadow.proposed" || e.type === "seat.used") && e.at.slice(0, 10) === period).length;
}
export function seatUsage(space: Space) {
  const period = budgetPeriod(space);
  return space.eventsOfType("seat.created").map(event => {
    const { id, budget } = event.data as SeatDefinition;
    return { id, budget, period, used: usage(space.read({ stream: event.stream }), period) };
  });
}
export function seatControl(space: Space, records: ReturnType<typeof kernelRecords>, command: Command, version: number) {
  const { actor, principal } = command;
  function record(stream: string, type: string, data: unknown) {
    return space.append({ stream, type, v: Object.hasOwn(seatV2, type) ? 2 : 1, data, actor, principal,
      intent: { id: command.intent!.id, v: version }, command: command.id }, {});
  }
  function manage(routes: ReadonlyMap<string, { route: ModuleRoute }>): CommandResult {
    if (actor.kind !== "person") return { status: "refused", code: "outside_role", message: "Only a person may manage seats." };
    const { id, task } = command.input as { id: string; task: string };
    const stream = "seat:" + id;
    if (command.type === "seat.create") {
      const seat = { minCases: 20, minAgreement: 0.95, ...command.input as SeatInput };
      const holder = records.identity(seat.holder);
      if (!id.trim() || !seat.area.trim() || space.streamVersion(stream) || !Number.isSafeInteger(seat.budget) || seat.budget < 0) return invalid("Invalid or existing seat.");
      if (!holder?.active || !["person", "agent"].includes(holder.kind)) return invalid("Expected an active person or agent.");
      if (!seat.intents.includes(command.intent!.id) || !seat.intents.every(i => records.intent(i)?.active)) return invalid("Expected active seat intents.");
      if (!Number.isSafeInteger(seat.minCases) || seat.minCases < 1 || seat.minAgreement < 0 || seat.minAgreement > 1) return invalid("Invalid evidence thresholds.");
      const types = seat.tasks.flatMap(commandTypes);
      const seatless = types.find(type => routes.get(type)?.route.seatless);
      if (seatless) return invalid(`Command ${seatless} cannot be bound to a seat.`);
      if (!types.length || new Set(types).size !== types.length ||
          types.some(type => !routes.has(type) || space.streamVersion(binding(seat.holder, type)))) return invalid("Unknown or conflicting seat task.");
      const existing = space.eventsOfType("seat.created").flatMap(e => {
        const changes = space.read({ stream: e.stream }).filter(event => event.type === "seat.narrowed");
        return (e.data as SeatDefinition).tasks.flatMap(task => currentClaims(task, changes));
      });
      const error = validateClaims(seat.tasks.flatMap(claims), existing);
      if (error) return error;
      return { status: "accepted", events: [record(stream, "seat.created", seat), ...types.map(task =>
        record(binding(seat.holder, task), "seat.bound", { id, task }))] };
    }
    const state = taskState(id, task);
    if (!state || !state.definition.intents.includes(command.intent!.id)) return invalid("Unknown task for this intent.");
    if (command.type === "seat.narrow") {
      const next = claims(command.input as StreamClaims);
      const error = validateClaims(next, []);
      if (error) return error;
      const current = currentClaims(state.task, state.history.filter(e => e.type === "seat.narrowed"));
      if (!next.every(claim => current.some(other => (!claim.prefix || other.prefix) && covers(other, claim.name)))) {
        return invalid("Replacement claims must stay within current claims.");
      }
      return { status: "accepted", events: [record(stream, "seat.narrowed", command.input)] };
    }
    if (command.type === "seat.shadow") {
      return { status: "accepted", events: [record(stream, "seat.shadowed", { id, task })] };
    }
    if (command.type === "seat.close") {
      const { caseId, reason } = command.input as { caseId: string; reason: string };
      const events = state.window.filter(e => (e.data as Case).caseId === caseId);
      if (!reason.trim() || !openForPerson(events)) return invalid("Expected an open proposal and a reason.");
      return { status: "accepted", events: [record(stream, "shadow.closed", { id, task, caseId, reason })] };
    }
    if (command.type !== "seat.activate" || state.mode !== "shadow") return invalid("Unexpected task mode.");
    const { report } = command.input as { report?: { address: string; sha256: string } };
    if (state.definition.activation === "report") {
      if (!report) return { status: "refused", code: "insufficient_evidence", message: "Expected an evaluation report." };
      if (report.address.length > 2048 || !/^[A-Za-z0-9][\x21-\x7e]*$/.test(report.address) || /^data:/i.test(report.address) || !/^[a-f0-9]{64}$/.test(report.sha256)) return invalid("Invalid evaluation report reference.");
      return { status: "accepted", events: [record(stream, "seat.activated", { id, task, report })] };
    }
    if (report) return invalid("This seat requires shadow cases.");
    const proposals = state.window.filter(e => e.type === "shadow.proposed");
    // A wrong border proposal counts until a person starts a new window with seat.shadow. An
    // intent change restarts agreement, but it must never erase a wrong border proposal.
    const borderMatches = new Set(state.evidence.filter(e => e.type === "shadow.compared" && (e.data as { matched: boolean }).matched)
      .map(e => (e.data as Case).caseId));
    const matches = new Set(state.window.filter(e => e.type === "shadow.compared" && (e.data as { matched: boolean }).matched)
      .map(e => (e.data as Case).caseId));
    const { minCases, minAgreement } = state.definition;
    const mayHold = taskMayHold(state.task, routes);
    const refused = (e: Event) => (e.data as { proposal: { refused?: boolean } }).proposal.refused === true;
    const matchedCases = proposals.filter(e => !refused(e) && matches.has((e.data as Case).caseId)).length;
    if (proposals.length < minCases || matchedCases / proposals.length < minAgreement ||
        state.evidence.some(e => e.type === "shadow.compared" && (e.data as { wrongBorder: boolean }).wrongBorder) ||
        state.evidence.some(e => e.type === "shadow.proposed" && (mayHold || (e.data as { border: boolean }).border) &&
          (refused(e) || !borderMatches.has((e.data as Case).caseId)))) {
      return { status: "refused", code: "insufficient_evidence", message: "Shadow evidence does not meet this seat's thresholds." };
    }
    return { status: "accepted", events: [record(stream, "seat.activated", { id, task })] };
  }
  function taskState(id: string, name: string, byCommand = false) {
    const events = space.read({ stream: "seat:" + id });
    const definition = events[0]?.data as SeatDefinition | undefined;
    const initial = definition?.tasks.find(t => byCommand ? commandTypes(t).includes(name) : t.type === name);
    if (!definition || !initial) return;
    const type = initial.type;
    const history = events.filter(e => (e.data as { task?: string }).task === type);
    const change = history.findLast(e => ["seat.activated", "seat.shadowed"].includes(e.type));
    const mode = change ? (change.type === "seat.activated" ? "live" : "shadow") : initial.mode;
    // Only a person's seat.shadow starts a new evidence window. Within it, a person's edit to a
    // seat intent restarts the agreement count for all its tasks. An agent's edit never does, so a
    // worker cannot erase its own mismatches.
    const shadowed = history.findLast(e => e.type === "seat.shadowed")?.seq ?? events[0].seq;
    const start = definition.intents.reduce((seq, intent) =>
      Math.max(seq, space.read({ stream: intentStream(intent) }).findLast(e => e.actor.kind === "person")?.seq ?? 0), shadowed);
    return { definition, task: initial, mode, events, history, window: history.filter(e => e.seq > start), evidence: history.filter(e => e.seq > shadowed) };
  }
  function openForPerson(events: Event[]) {
    const [prior] = events;
    return events.length === 1 && prior.type === "shadow.proposed" && prior.principal === actor.id &&
      prior.intent?.id === command.intent!.id && prior.intent.v === version;
  }
  let liveSeat: SeatDefinition | undefined;
  function decide(route: ModuleRoute, approved: boolean, routes: ReadonlyMap<string, { route: ModuleRoute }>): CommandResult | (() => Event) | undefined {
    const ref = command.task;
    if (!ref && actor.kind === "person") return;
    const bound = space.read({ stream: binding(actor.id, command.type) })[0]?.data as { id: string } | undefined;
    const restricted = (message: string): CommandResult => ({ status: "refused", code: "task_restricted", message });
    if (actor.kind !== "person" && !bound) {
      if (ref || space.eventsOfType("seat.bound").some(e => (e.data as { task: string }).task === command.type))
        return restricted("Wrong task holder.");
      return;
    }
    const id = ref?.seat ?? bound!.id;
    const state = taskState(id, ref?.type ?? command.type, !ref);
    if (!state || !state.definition.intents.includes(command.intent!.id)) return invalid("Unknown task for this intent.");
    const type = state.task.type;
    const allowed = commandTypes(state.task).includes(command.type);
    if (actor.kind !== "person" && (bound?.id !== id || !allowed || state.definition.holder !== actor.id)) return restricted("Wrong task holder.");
    if (!allowed) return invalid("Task reference has a different command type.");
    if (actor.kind !== "person") {
      if (state.mode === "manual" || (state.mode === "shadow" && (!ref || approved))) return restricted("This task requires a person.");
      if (state.mode === "live" && space.eventsOfType("seat.bound").some(e => {
        const other = e.data as { task: string; id: string };
        return other.task === command.type && other.id !== id;
      })) return restricted("Another seat also binds this task.");
    }
    const events = ref ? state.history.filter(e => (e.data as Case).caseId === ref.caseId) : [];
    const prior = events.find(e => e.type === "shadow.proposed");
    if (actor.kind !== "person" && usage(state.events, budgetPeriod(space)) >= Math.floor(state.definition.budget)) {
      return { status: "refused", code: "budget_exhausted", message: "The seat has spent its daily budget." };
    }
    if (state.mode !== "shadow" && !prior) {
      if (actor.kind !== "person") {
        liveSeat = state.definition;
        return () => record("seat:" + id, "seat.used", { task: type });
      }
      return;
    }
    if (state.mode === "live" && prior && actor.kind !== "person") return invalid("This case already has a proposal.");
    if (!ref?.caseId.trim()) return invalid("A shadow task needs a case id.");
    const fields = { task: type, caseId: ref.caseId };
    const stream = "seat:" + id;
    const proposal = { type: command.type, input: command.input, expects: command.expects, expiresAt: command.expiresAt ?? null };
    if (actor.kind !== "person") {
      if (events.length) return invalid("This case already has a proposal.");
      const outcome = route.run(space, command);
      const wouldHold = "held" in outcome;
      // An alternative has its own input schema. Never run it through the original route.
      const border = wouldHold || taskMayHold(state.task, routes);
      const refused = "refusal" in outcome;
      return { status: "accepted", events: [record(stream, "shadow.proposed", { ...fields, proposal: { ...proposal, wouldHold, refused }, border })] };
    }
    if (!prior || !openForPerson(events) || !state.window.includes(prior)) {
      return invalid("Expected an open proposal for this person and intent.");
    }
    const { proposal: expected, border } = prior.data as { proposal: Record<string, unknown>; border: boolean };
    const compareExpiry = approved || (expected.wouldHold ?? border);
    const differences: Record<string, { proposed: unknown; actual: unknown }> = {};
    for (const [key, actual] of Object.entries(proposal)) {
      if (key === "expiresAt" && !compareExpiry) continue;
      if (canonicalJson(expected[key]) !== canonicalJson(actual)) differences[key] = { proposed: expected[key], actual };
    }
    if (expected.refused === true) differences.outcome = { proposed: "refused", actual: "executed" };
    const matched = Object.keys(differences).length === 0;
    return () => record("seat:" + ref.seat, "shadow.compared", { task: ref.type, caseId: ref.caseId, matched, differences, wrongBorder: (border || approved) && !matched });
  }
  function restrictEffects(events: readonly { stream: string }[]): CommandResult | undefined {
    if (actor.kind === "person") return;
    for (const event of space.eventsOfType("seat.created")) {
      const seat = event.data as SeatDefinition;
      const changes = space.read({ stream: event.stream }).filter(e => e.type === "seat.narrowed");
      for (const task of seat.tasks) {
        if (!currentClaims(task, changes).some(claim => events.some(event => covers(claim, event.stream)))) continue;
        if (seat.holder !== actor.id || !commandTypes(task).includes(command.type) || taskState(seat.id, task.type)?.mode !== "live") {
          return { status: "refused", code: "task_restricted", message: "A seat owns this stream." };
        }
      }
    }
  }
  return { manage, decide, restrictEffects, get liveSeat() { return liveSeat; } };
}
