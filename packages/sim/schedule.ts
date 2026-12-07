import type { clock } from "./clock";

export type Task = () => void | Promise<void>;

export function scheduler(time: ReturnType<typeof clock>, limits: { simulatedMs?: number; realMs?: number } = {}) {
  const simulatedMs = limits.simulatedMs ?? Number.MAX_SAFE_INTEGER;
  const realMs = limits.realMs ?? 5000;
  if (!Number.isSafeInteger(simulatedMs) || simulatedMs < 0 || !Number.isSafeInteger(realMs) ||
      realMs < 1 || realMs > 2_147_483_647) throw new Error("Invalid step limits");
  const queue: { at: number; delay: number; name: string; seq: number; task: Task }[] = [];
  let seq = 0;
  return {
    after(delay: number, name: string, task: Task) {
      if (!Number.isSafeInteger(delay) || delay < 0) throw new RangeError("Invalid delay");
      queue.push({ at: time.now().getTime() + delay, delay, name, seq: ++seq, task });
    },
    // `settle` runs after every task, so work a task started but did not await finishes, and its
    // consequences are scheduled, before anything else happens.
    async run(settle: () => Promise<void> = async () => {}, until?: number) {
      while (queue.length) {
        queue.sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.seq - b.seq));
        const next = queue.shift()!;
        if (until !== undefined && next.at > until) break;
        if (next.delay > simulatedMs) throw new Error(next.name + " exceeded the simulated step limit");
        time.advance(next.at);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("work still running at the real-time step limit")), realMs);
          });
          await Promise.race([timeout, (async () => { await next.task(); await settle(); })()]);
        } catch (error) {
          throw new Error(next.name + ": " + String(error));
        } finally { clearTimeout(timer); }
      }
      if (until !== undefined) time.advance(until);
    },
  };
}
