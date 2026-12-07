import type { Caller, Operations } from "@singularity/interface";
import { isObject, type Event } from "@singularity/kernel";
import type { Item } from "./trace";

export function port(api: Operations, observer: Caller, record: (item: Item) => void) {
  let cursor = 0;
  async function events() {
    const result = await api.call("kernel.events", { afterSeq: cursor }, observer);
    if (!isObject(result) || !Array.isArray(result.value)) throw new Error("Cannot observe the event log");
    for (const event of result.value as Event[]) {
      record({ kind: "event", event });
      cursor = event.seq;
    }
  }
  let pending = Promise.resolve();
  return {
    events,
    /** Resolves when every call started so far has finished and its events are recorded. */
    async settled() { await pending; },
    async call(caller: Caller, operation: string, input: unknown) {
      const interaction = pending.then(async () => {
        record({ kind: "action", caller, operation, input });
        const output = await api.call(operation, input, caller);
        record({ kind: "result", caller, operation, output });
        await events();
        return output;
      });
      pending = interaction.then(() => {});
      // Propagate errors to the caller without leaving a second rejected promise.
      void pending.catch(() => {});
      return interaction;
    },
  };
}
