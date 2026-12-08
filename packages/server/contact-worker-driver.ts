import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { openKernel } from "@singularity/kernel";
import { reserveCall } from "../grader-claude";
import { createWorker, type Options } from "../worker-claude";
import type { Conversation, WorkerFactory } from "./contact-turn";

export function configuredContactDriver(commands: ReturnType<typeof openKernel>["commands"],
  env = process.env, now = () => new Date()) {
  if (env.SNG_CONTACT_WORKER !== "claude") return;
  const directory = env.SNG_CONTACT_WORKER_RECORDINGS;
  const keyFile = env.SNG_CONTACT_WORKER_KEY_FILE;
  const limit = env.SNG_CONTACT_WORKER_DAILY_CAP ?? "";
  const effort = env.SNG_CONTACT_WORKER_EFFORT ?? "low";
  const model = env.SNG_CONTACT_WORKER_MODEL ?? "claude-haiku-5-5";
  if (!directory || !keyFile || !/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(Number(limit)) ||
      !["low", "medium", "high", "xhigh", "max"].includes(effort) || !model.trim()) return;
  const apiKey = readFileSync(keyFile, "utf8").trim();
  if (!apiKey) return;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const day = () => now().toISOString().slice(0, 10);
  const worker: WorkerFactory = (pages, grants) => {
    const today = day();
    const path = join(directory, today);
    let reservation: string;
    return createWorker<Conversation>({
      directory: path, apiKey, mode: "record", model, effort: effort as Options<Conversation>["effort"],
      beforeLiveCall() {
        const attempt = now();
        if (attempt.toISOString().slice(0, 10) !== today) throw new Error("Contact turn crossed midnight.");
        reservation = reserveCall(path, Number(limit), attempt);
      },
      onLiveUsage(usage) {
        const tokens = usage.input_tokens + usage.output_tokens +
          (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
        writeFileSync(reservation, String(tokens), { mode: 0o600 });
      },
      commands: () => Object.fromEntries([...grants, "contact.escalate"].map(type => {
        const schema = commands.get(type);
        if (schema?.type !== "object") throw new Error("Missing contact command schema.");
        return [type, schema];
      })),
      playbook: async () => pages.map(page => JSON.stringify(page)),
    });
  };
  function summarize(log: (message: string) => void) {
    for (const prior of readdirSync(directory!)) {
      if (!/^\d{4}-\d\d-\d\d$/.test(prior) || prior >= day()) continue;
      const path = join(directory!, prior);
      const files = readdirSync(path);
      if (files.includes("summarized")) continue;
      const calls = files.filter(name => name.endsWith(".call"));
      const tokens = calls
        .reduce((total, name) => total + Number(readFileSync(join(path, name), "utf8")), 0);
      log("Contact worker " + prior + " calls=" + calls.length + " tokens=" + tokens);
      writeFileSync(join(path, "summarized"), "", { mode: 0o600 });
    }
  }
  return { worker, summarize };
}
