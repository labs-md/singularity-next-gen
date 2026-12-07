import type { Projection } from "@singularity/kernel";

// Index creation events by the id in their payload.
export function entries<T extends { id: string }>(type: string): Projection<Map<string, T>> {
  return {
    outputSchema: { type: "object", additionalProperties: { type: "object" } },
    init: () => new Map(),
    apply(state, event) {
      if (event.type !== type) return state;
      const data = event.data as T;
      return new Map(state).set(data.id, data);
    },
  };
}
