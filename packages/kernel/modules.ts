import type { EventDefinition } from "./catalog";
import type { Schema } from "./json";
import type { Actor, EventInput, Space } from "./space";

export interface Command<Input = unknown> {
  id: string;
  type: string;
  actor: Actor;
  principal: string | null;
  intent: { id: string } | null;
  expects: Readonly<Record<string, number>>;
  /** Optional deadline for approving a held command, in ISO UTC format. */
  expiresAt?: string;
  task?: { seat: string; type: string; caseId: string };
  input: Input;
}

export type ProjectionEvent = ReturnType<Space["readLatest"]>[number];
export interface Projection<S> {
  outputSchema?: Record<string, unknown>;
  init(): S;
  apply(state: S, event: ProjectionEvent): S;
}

// A long-lived host can checkpoint projections between turns. Decisions still replay the
// transaction's own suffix. Never retain a decision's mutable state or uncommitted writes.
type Prefix = { seq: number; state: unknown };
const prefixes = new WeakMap<Space, Map<Projection<unknown>, Prefix>>();

export function checkpointProjections(space: Space) {
  if (space.inTransaction()) throw new Error("Checkpoint only between transactions.");
  const projections = prefixes.get(space);
  if (!projections) {
    prefixes.set(space, new Map());
    return;
  }
  if (!projections.size) return;
  space.readTransaction(() => {
    const afterSeq = Math.min(...Array.from(projections.values(), prefix => prefix.seq));
    if (afterSeq === space.head()) return;
    const events = space.readLatest({ afterSeq });
    for (const [projection, prefix] of projections) {
      for (const event of events) {
        if (event.seq <= prefix.seq) continue;
        prefix.state = projection.apply(prefix.state, event);
        prefix.seq = event.seq;
      }
    }
  });
}

export function rebuild<S>(space: Space, projection: Projection<S>, range: { throughSeq?: number; throughTime?: Date } = {}): S {
  const entries = prefixes.get(space);
  if (entries && range.throughSeq === undefined && range.throughTime === undefined) {
    let prefix = entries.get(projection);
    if (!prefix) {
      prefix = { seq: 0, state: projection.init() };
      entries.set(projection, prefix);
    }
    const state = structuredClone(prefix.state) as S;
    return space.readLatest({ afterSeq: prefix.seq }).reduce((current, event) => projection.apply(current, event), state);
  }
  return space.readLatest(range).reduce((state, event) => projection.apply(state, event), projection.init());
}

type OptionalKeys<S> = S extends { optional: readonly (infer K extends string)[] } ? K : never;
type Input<S> = S extends { type: "string" } ? string
  : S extends { type: "number" } ? number
  : S extends { type: "boolean" } ? boolean
  : S extends { type: "enum"; values: readonly (infer V)[] } ? V
  : S extends { type: "array"; items: infer I } ? Input<I>[]
  : S extends { type: "object"; properties: infer P }
    ? { [K in Exclude<keyof P, OptionalKeys<S>>]: Input<P[K]> } & { [K in Extract<keyof P, OptionalKeys<S>>]?: Input<P[K]> }
    : unknown;

type ProposedEvent = Pick<EventInput, "type" | "stream" | "v" | "data">;
export type Decision = { events: readonly ProposedEvent[] } | { refusal: string };
type Outcome = Decision | { held: true; display?: { text: string }; events: readonly ProposedEvent[] };
type EventSchema = Pick<EventDefinition, "v" | "schema" | "upcast"> & Partial<Pick<EventDefinition, "consumers" | "owner">>;

/** What a module may know besides its state and the command. */
export interface DecisionContext { readonly now: Date }

export interface ModuleRoute {
  seatless?: boolean;
  /** Whether this route can require personal approval. */
  mayHold?: boolean;
  schema: Schema;
  run(space: Space, command: Command, approved?: boolean): Outcome;
}

export interface ReadSubject { module: string; id: string }

export interface ProjectionQuery {
  refuseAgents?: boolean;
  subject?(input: Record<string, unknown>): ReadSubject;
  outputSchema: Record<string, unknown>;
  schema: Schema;
  permission: string;
  run(space: Space, input: Record<string, unknown>, actor: Actor, principal: string | null): unknown;
}

export interface ContextContribution {
  describe(event: ProjectionEvent): { source: string; title: string; body: string; role: string };
  canRead(space: Space, event: ProjectionEvent, actor: Actor, principal: string | null): boolean;
}

export interface KernelModule {
  agentMayRead?(space: Space, actor: Actor, principal: string | null, subjectId: string): boolean;
  context?: Readonly<Record<string, ContextContribution>>;
  projections?: Readonly<Record<string, Projection<unknown>>>;
  queries?: ReadonlyMap<string, ProjectionQuery>;
  name: string;
  events: Record<string, EventSchema | readonly EventSchema[]>;
  routes: ReadonlyMap<string, ModuleRoute>;
}

export function defineModule<State, const Schemas extends Record<string, Schema>>(definition: {
  name: string;
  events: KernelModule["events"];
  projections: { [K in keyof State]: Projection<State[K]> };
  queries?: Partial<Record<keyof NoInfer<State>, ProjectionQuery & { name: string }>>;
  commands: { [K in keyof Schemas]: {
    schema: Schemas[K];
    seatless?: boolean;
    border?: boolean | ((state: Readonly<State>, command: Command<Input<Schemas[K]>>) => boolean);
    /** `now` is the time the resulting events will carry; for a held command, the time it is released. */
    decide(state: Readonly<State>, command: Command<Input<Schemas[K]>>, context: DecisionContext): Decision;
  } };
}) {
  const routes = new Map<string, ModuleRoute>();
  function reduce<K extends keyof State>(key: K, events: ProjectionEvent[]): State[K] {
    const projection = definition.projections[key];
    return events.reduce((state, event) => projection.apply(state, event), projection.init());
  }
  for (const type in definition.commands) {
    const handler = definition.commands[type];
    // A seatless command runs outside every seat, so it would also run outside the seat's mandate.
    if (handler.seatless && handler.border) throw new Error("Command " + type + " cannot be both seatless and a border");
    routes.set(type, { schema: handler.schema, seatless: handler.seatless, mayHold: Boolean(handler.border), run(space, command, approved = false) {
      const state = Object.create(null) as State;
      if (prefixes.has(space)) {
        for (const key in definition.projections) state[key] = rebuild(space, definition.projections[key]);
      } else {
        const events = space.readLatest();
        for (const key in definition.projections) state[key] = reduce(key, events);
      }
      // Intake validates input against this handler's schema before routing.
      const checked = command as Command<Input<Schemas[typeof type]>>;
      const decision = handler.decide(state, checked, { now: space.now() });
      if ("refusal" in decision) return decision;
      if (!approved && (typeof handler.border === "function" ? handler.border(state, checked) : handler.border)) return { held: true, events: decision.events };
      return decision;
    } });
  }
  const queries = new Map<string, ProjectionQuery>();
  for (const key in definition.projections) {
    const custom = definition.queries?.[key];
    const name = custom?.name ?? definition.name + "." + key;
    if (queries.has(name)) throw new Error("Duplicate projection query " + name);
    queries.set(name, custom ?? {
      permission: name,
      outputSchema: definition.projections[key].outputSchema ?? {},
      schema: { type: "object", properties: { throughSeq: { type: "number" }, throughTime: { type: "string" } },
        optional: ["throughSeq", "throughTime"] },
      run(space, input) {
        const throughSeq = input.throughSeq as number | undefined;
        const throughTime = input.throughTime === undefined ? undefined : new Date(input.throughTime as string);
        if (throughSeq !== undefined && (!Number.isSafeInteger(throughSeq) || throughSeq < 0)) throw new TypeError("Invalid sequence.");
        if (throughTime && !Number.isFinite(throughTime.getTime())) throw new TypeError("Invalid time.");
        return reduce(key, space.readLatest({ throughSeq, throughTime }));
      },
    });
  }
  return { name: definition.name, events: definition.events, queries, projections: definition.projections, routes } satisfies KernelModule & { projections: typeof definition.projections };
}
