import { isObject, kernelRecords, rebuild, type openKernel } from "@singularity/kernel";
import { MissingRecording } from "../worker-claude/recordings";
import { DailyCallCap, modelGrader } from "../grader-claude";
import type { Operations } from "../interface";
import { contact } from "../modules/contact";
import { ruleGrade, type Evidence, type Kind, type QualityPolicy } from "../modules/contact/quality";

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
export function liveGraderWarnings(space: ReturnType<typeof openKernel>["space"], recording: boolean,
  lastReported: Map<string, string>, log: (warning: string) => void) {
  const configs = space.readLatest({ stream: "contact-policy:settings" });
  const now = space.now();
  const day = now.toISOString().slice(0, 10);
  const policies = new Map<string, QualityPolicy>();
  for (const { data } of configs) {
    const policy = data as QualityPolicy;
    policies.set(JSON.stringify([policy.seat, policy.task]), policy);
  }
  const samples = recording ? rebuild(space, contact.projections.samples).rows : undefined;
  for (const [key, { seat, task }] of policies) {
    if (lastReported.get(key) === day) continue;
    const activation = space.read({ stream: "seat:" + seat }).findLast(e =>
      (e.type === "seat.activated" || e.type === "seat.shadowed") && (e.data as { task: string }).task === task);
    if (activation?.type !== "seat.activated") continue;
    if (samples) {
      const rows = [...samples.values()].filter(s => s.policy.seat === seat && s.policy.task === task);
      if (!rows.some(s => !s.grades.model) ||
          rows.some(s => s.modelAt !== undefined && s.modelAt > now.getTime() - 86_400_000)) continue;
    }
    const reason = recording ? "Samples are pending with no model grade in the past 24 hours." :
      "Model recording is disabled.";
    log("Live contact task " + seat + "/" + task + ": " + reason +
      " No conversation can be graded bad and no quality hold can engage.");
    lastReported.set(key, day);
  }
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
  const recording = !!model && args[0] === "--record";
  async function sweep() {
    const config = kernel.space.readLatest({ stream: "contact-policy:settings" }).at(-1);
    if (!config?.intent || !kernel.commands.has("contact.grade")) return;
    liveGraderWarnings(kernel.space, recording, lastReported, log);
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
    void tick();
    const timer = setInterval(tick, interval);
    return async () => { stopped = true; clearInterval(timer); await active; };
  } };
}
