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
  input: Input;
}

export type ProjectionEvent = ReturnType<Space["readLatest"]>[number];
export interface Projection<S> {
  init(): S;
  apply(state: S, event: ProjectionEvent): S;
}

export function rebuild<S>(space: Space, projection: Projection<S>, range: { throughSeq?: number; throughTime?: Date } = {}): S {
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
type Outcome = Decision | { held: true };
type EventSchema = Pick<EventDefinition, "v" | "schema" | "upcast"> & Partial<Pick<EventDefinition, "consumers" | "owner">>;

export interface ModuleRoute {
  schema: Schema;
  run(space: Space, command: Command, approved?: boolean): Outcome;
}

export interface KernelModule {
  name: string;
  events: Record<string, EventSchema | readonly EventSchema[]>;
  routes: ReadonlyMap<string, ModuleRoute>;
}

export function defineModule<State, const Schemas extends Record<string, Schema>>(definition: {
  name: string;
  events: KernelModule["events"];
  projections: { [K in keyof State]: Projection<State[K]> };
  commands: { [K in keyof Schemas]: {
    schema: Schemas[K];
    border?: boolean | ((state: Readonly<State>, command: Command<Input<Schemas[K]>>) => boolean);
    decide(state: Readonly<State>, command: Command<Input<Schemas[K]>>): Decision;
  } };
}) {
  const routes = new Map<string, ModuleRoute>();
  function reduce<K extends keyof State>(key: K, events: ProjectionEvent[]): State[K] {
    const projection = definition.projections[key];
    return events.reduce((state, event) => projection.apply(state, event), projection.init());
  }
  for (const type in definition.commands) {
    const handler = definition.commands[type];
    routes.set(type, { schema: handler.schema, run(space, command, approved = false) {
      const events = space.readLatest();
      const state = Object.create(null) as State;
      for (const key in definition.projections) state[key] = reduce(key, events);
      // Intake validates input against this handler's schema before routing.
      const checked = command as Command<Input<Schemas[typeof type]>>;
      if (!approved && (typeof handler.border === "function" ? handler.border(state, checked) : handler.border)) return { held: true };
      return handler.decide(state, checked);
    } });
  }
  return { name: definition.name, events: definition.events, projections: definition.projections, routes } satisfies KernelModule & { projections: typeof definition.projections };
}
