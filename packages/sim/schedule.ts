import type { clock } from "./clock";

export type Task = () => void | Promise<void>;

export function scheduler(time: ReturnType<typeof clock>) {
  const queue: { at: number; name: string; seq: number; task: Task }[] = [];
  let seq = 0;
  return {
    after(delay: number, name: string, task: Task) {
      if (!Number.isSafeInteger(delay) || delay < 0) throw new RangeError("Invalid delay");
      queue.push({ at: time.now().getTime() + delay, name, seq: ++seq, task });
    },
    // `settle` runs after every task, so work a task started but did not await finishes, and its
    // consequences are scheduled, before anything else happens.
    async run(settle: () => Promise<void> = async () => {}, until?: number) {
      while (queue.length) {
        queue.sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.seq - b.seq));
        const next = queue.shift()!;
        if (until !== undefined && next.at > until) break;
        time.advance(next.at);
        await next.task();
        await settle();
      }
      if (until !== undefined) time.advance(until);
    },
  };
}
