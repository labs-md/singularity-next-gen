import { validate, type Schema } from "./json";

export interface EventDefinition {
  type: string;
  v: number;
  schema: Schema;
  producer: string;
  consumers: readonly string[];
  owner: string;
  // Converts data from the preceding version to this version.
  upcast?: (previous: unknown) => unknown;
}

export class EventCatalog {
  private readonly types = new Map<string, EventDefinition[]>();

  register(definition: EventDefinition): void {
    const { type, v, upcast, ...metadata } = definition;
    if (!/^[a-z]+\.[a-z]+$/.test(type)) throw new Error("Invalid event type " + type);
    const versions = this.types.get(type) ?? [];
    if (v !== versions.length + 1) throw new Error("Expected next schema version for " + type);
    if ((v > 1) !== (typeof upcast === "function")) throw new Error("Invalid upcaster for " + type);
    versions.push({ type, v, upcast, ...structuredClone(metadata) });
    this.types.set(type, versions);
  }

  entries(): EventDefinition[] {
    return [...this.types.values()].flat().map(({ upcast, ...entry }) => ({ ...structuredClone(entry), upcast }));
  }

  validate(type: string, v: number, data: unknown): void {
    const entry = this.types.get(type)?.[v - 1];
    if (!entry || entry.v !== v) throw new Error("Unknown event schema " + type + " v" + v);
    validate(entry.schema, data);
  }

  latest(type: string, v: number, data: unknown): { v: number; data: unknown } {
    this.validate(type, v, data);
    const versions = this.types.get(type)!;
    for (const next of versions.slice(v)) {
      data = next.upcast!(structuredClone(data));
      validate(next.schema, data);
    }
    return { v: versions.length, data };
  }
}
