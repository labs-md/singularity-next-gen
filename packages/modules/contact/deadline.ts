import { isObject } from "@singularity/kernel";

export const deadlineActor = { id: "contact-deadline", kind: "connector" } as const;
export const deadlineCap = ["contact.queue", "contact.escalate"];
export const defaultIntervalMs = 60_000;
export const notElapsed = "Handover timeout has not elapsed.";

export async function sweepDeadline(queue: () => Promise<unknown>, check: (id: string) => Promise<unknown>,
  log: (error: unknown) => void, stopped = () => false) {
  const result = await queue();
  if (!isObject(result) || !Array.isArray(result.value)) throw new Error("contact.queue: " + JSON.stringify(result));
  let pending = false;
  for (const row of result.value) {
    if (stopped()) break;
    if (!row.pending) continue;
    pending = true;
    let outcome: unknown;
    try { outcome = await check(row.id); }
    catch (error) { log(error); continue; }
    if (isObject(outcome) && (outcome.status === "accepted" ||
      (outcome.status === "refused" && outcome.code === "refused_by_module" && outcome.message === notElapsed))) continue;
    log({ conversation: row.id, outcome });
  }
  return pending;
}
