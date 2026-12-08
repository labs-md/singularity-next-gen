import { isObject, kernelRecords, type openKernel } from "@singularity/kernel";
import { MissingRecording } from "../worker-claude/recordings";
import { DailyCallCap, modelGrader } from "../grader-claude";
import type { Operations } from "../interface";
import { ruleGrade, type Evidence, type Kind } from "../modules/contact/quality";

export const graderActor = { id: "contact-grader", kind: "connector" } as const;
export const graderCap = ["contact.samples", "contact.grade", "page.read"];

function configuredModel(directory: string | undefined, args: readonly string[]) {
  if (!args.length) {
    if (!directory && process.env.ANTHROPIC_API_KEY) throw new Error("Set SNG_CONTACT_GRADER_RECORDINGS for grading.");
    return directory ? modelGrader(directory) : undefined;
  }
  if (!directory || args.length !== 3 || args[0] !== "--record" || args[1] !== "--max-calls" ||
      !/^[1-9]\d*$/.test(args[2])) throw new Error("Expected a recordings directory and --record --max-calls N.");
  return modelGrader(directory, { record: true, maxCalls: Number(args[2]) });
}
export function contactGrader(kernel: ReturnType<typeof openKernel>, api: Operations, directory?: string,
  args: readonly string[] = [], log: (error: unknown) => void = console.error) {
  let model: ReturnType<typeof modelGrader> | undefined;
  try { model = configuredModel(directory, args); } catch (error) { log(error); }
  let stopped = false;
  let active: Promise<void> | undefined;
  let problem = "";
  const lastReported = new Map<string, string>();
  function reportFailure(id: string, grader: Kind, error: unknown) {
    if (error instanceof DailyCallCap || error instanceof MissingRecording) {
      const cause = error instanceof DailyCallCap ? "cap" : "missing";
      const day = kernel.space.now().toISOString().slice(0, 10);
      if (lastReported.get(cause) === day) return;
      lastReported.set(cause, day);
    }
    log({ id, grader, error });
  }
  function warnOnce(message: string) {
    if (message && problem !== message) log(new Error(message));
    problem = message;
  }
  async function sweep() {
    const config = kernel.space.readLatest({ stream: "contact-policy:settings" }).at(-1);
    if (!config?.intent || !kernel.commands.has("contact.grade")) return;
    const principal = config.actor.id;
    const cap = kernelRecords(kernel.space).delegation(graderActor.id, principal)?.cap ?? [];
    if (!graderCap.every(p => cap.includes(p))) {
      warnOnce("Delegate exactly " + graderCap.join(", ") + " to contact-grader for " + principal);
      return;
    }
    const caller = { actor: graderActor, principal };
    const result = await api.call("contact.samples", model ? {} : { grader: "rule" }, caller);
    if (!isObject(result) || !Array.isArray(result.value)) {
      warnOnce("contact.samples unavailable to contact-grader for " + principal);
      return;
    }
    warnOnce(cap.some(p => !graderCap.includes(p)) ? "Narrow the contact-grader delegation for " + principal : "");
    for (const row of result.value as (Evidence & { id: string; pending: Kind[]; complete: boolean })[]) {
      for (const grader of row.pending) {
        if (stopped) return;
        if (grader === "model" && !model) continue;
        try {
          if (!row.complete) throw new Error("Sample evidence unavailable.");
          const grade = grader === "rule" ? { verdict: ruleGrade(row) } : await model!(row);
          if (stopped) return;
          const response = await api.call("contact.grade", { id: crypto.randomUUID(), intent: { id: config.intent.id },
            expects: {}, input: { id: row.id, grader, ...grade } }, caller);
          if (!isObject(response) || response.status !== "accepted") throw new Error("Grade refused.");
        } catch (error) { reportFailure(row.id, grader, error); }
      }
    }
  }
  async function tick() {
    if (active || stopped) return;
    active = sweep().catch(log);
    try { await active; } finally { active = undefined; }
  }
  return { tick, start(interval = 60_000) {
    const timer = setInterval(tick, interval);
    return async () => { stopped = true; clearInterval(timer); await active; };
  } };
}
