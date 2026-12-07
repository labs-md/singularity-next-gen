import type { Caller, Operations } from "@singularity/interface";
import { isObject, type Event } from "@singularity/kernel";
import type { Item } from "./trace";

export function port(api: Operations, observer: Caller, record: (item: Item) => void) {
  let cursor = 0;
  let closed = false;
  let outstanding = 0;
  let started = 0;

  let failure: Error | undefined;
  async function events(actorCall = false) {
    const result = await api.call("kernel.events", { afterSeq: cursor }, observer);
    if (actorCall && closed) return;
    if (!isObject(result) || !Array.isArray(result.value)) throw new Error("Cannot observe the event log");
    for (const event of result.value as Event[]) {
      record({ kind: "event", event });
      cursor = event.seq;
    }
  }
  async function interact(caller: Caller, operation: string, input: unknown, actorCall = false) {
    record({ kind: "action", caller, operation, input });
    const output = await api.call(operation, input, caller);
    if (!actorCall || !closed) {
      record({ kind: "result", caller, operation, output });
      await events(actorCall);
    }
    return output;
  }
  let pending = Promise.resolve();
  return {
    events,
    observe: (operation: string, input: unknown) => interact(observer, operation, input),
    close() { closed = true; return outstanding; },
    async settled() {
      let observed: number;
      do {
        observed = started;
        await pending;
        // Drain promise continuations, including those that start another call.
        await new Promise<void>(resolve => setImmediate(resolve));
      } while (observed !== started && !closed);
      if (failure) throw failure;
    },
    call(caller: Caller, operation: string, input: unknown) {
      const refused = { status: "refused", code: "run_closed" };
      // A late call still yields to the event loop, so a runaway actor cannot starve the process.
      if (closed) return new Promise(resolve => setImmediate(() => resolve(refused)));
      ++outstanding;
      ++started;
      const interaction = pending.then(async () => {
        // Yield between calls so an endless chain can reach its watchdog.
        await new Promise<void>(resolve => setImmediate(resolve));
        return closed ? refused : interact(caller, operation, input, true);
      });
      pending = interaction.then(() => { --outstanding; }, error => {
        --outstanding;
        failure = new Error(operation + " failed: " + String(error));
      });
      return interaction;
    },
  };
}
