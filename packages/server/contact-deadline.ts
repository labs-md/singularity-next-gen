import { isObject, kernelRecords, type openKernel } from "@singularity/kernel";
import type { Operations } from "../interface";
import { deadlineActor, deadlineCap, defaultIntervalMs, sweepDeadline } from "../modules/contact/deadline";

type Timer = (run: () => Promise<void>, ms: number) => () => void;
const every: Timer = (run, ms) => {
  const timer = setInterval(run, ms);
  return () => clearInterval(timer);
};

export function contactDeadline(kernel: ReturnType<typeof openKernel>, api: Operations,
  setting = String(defaultIntervalMs), timer = every, log: (error: unknown) => void = console.error) {
  const ms = Number(setting);
  if (!/^\d+$/.test(setting) || !Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) {
    throw new Error("SNG_CONTACT_INTERVAL_MS must be a positive timer interval in milliseconds.");
  }
  function configuration() {
    if (!kernel.commands.has("contact.escalate")) return;
    const config = kernel.space.readLatest({ stream: "contact-policy:settings" }).at(-1);
    if (!config) return;
    if (!isObject(config.data) || typeof config.data.handoverMs !== "number" || !config.intent) {
      throw new Error("Invalid contact policy.");
    }
    if (ms >= config.data.handoverMs) throw new Error("SNG_CONTACT_INTERVAL_MS must be shorter than handoverMs.");
    return { caller: { actor: deadlineActor, principal: config.actor.id }, intent: { id: config.intent.id } };
  }
  configuration();
  let stopped = false;
  let active: Promise<void> | undefined;
  async function tick() {
    const config = configuration();
    if (!config) return;
    const { caller, intent } = config;
    const delegation = kernelRecords(kernel.space).delegation(deadlineActor.id, caller.principal);
    if (delegation?.cap.some(permission => !deadlineCap.includes(permission))) {
      throw new Error("The contact-deadline delegation exceeds its required permissions.");
    }
    await sweepDeadline(() => api.call("contact.queue", {}, caller), id => api.call("contact.escalate",
      { id: crypto.randomUUID(), intent, expects: {}, input: { id, timeout: true } }, caller), log, () => stopped);
  }
  return {
    start() {
      const cancel = timer(async () => {
        if (active || stopped) return;
        active = tick().catch(log);
        try { await active; } finally { active = undefined; }
      }, ms);
      return async () => {
        if (!stopped) { stopped = true; cancel(); }
        await active;
      };
    },
  };
}
