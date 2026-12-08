import { readFileSync, writeFileSync } from "node:fs";
import { isObject, kernelRecords, mandatePermitsField, rebuild, type openKernel, type WorkerCard } from "@singularity/kernel";
import type { Operations } from "../interface";
import { contact } from "../modules/contact";
import { contactTurn, conversationTask, type ConversationRow, type Revision, type WorkerFactory } from "./contact-turn";
import { configuredContactDriver } from "./contact-worker-driver";

type Kernel = ReturnType<typeof openKernel>;
type Driver = { worker: WorkerFactory; summarize?: (log: (message: string) => void) => void };
const triggers = ["contact.received", "contact.returned"];
type Read = (name: string, args: Record<string, unknown>) => Promise<unknown>;

async function playbook(read: Read, root: string) {
  const pages: Revision[] = [];
  const pending = [root];
  const seen = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const page = await read("page.read", { id }) as { history: Revision[] } | null;
    if (!page) continue;
    const { body, version } = page.history.at(-1)!;
    pages.push({ id, body, version });
    const children = await read("page.browse", { parent: id }) as { id: string }[];
    pending.push(...children.map(child => child.id));
  }
  return pages;
}

export async function contactWorker(kernel: Kernel, api: Operations,
  configure: () => Driver | undefined = () => configuredContactDriver(kernel.commands),
  log: (message: string) => void = console.warn, warningFile?: string) {
  const { space } = kernel;
  const stopping = new AbortController();
  const subscription = await space.writeWhenFree(() => space.subscribe("server.contact-worker", triggers));
  let driver: Driver | undefined;
  try { driver = configure(); } catch { /* Report through the daily warning. */ }
  let warned = "", summarized = "";
  if (warningFile && (await Bun.file(warningFile).exists())) {
    try { warned = readFileSync(warningFile, "utf8"); } catch { /* Keep reporting if the state file is unavailable. */ }
  }
  let active: Promise<void> | undefined;
  let stopped = false;
  const day = () => space.now().toISOString().slice(0, 10);
  function warn() {
    if (warned === day()) return;
    warned = day();
    log("Contact task has no available worker. The deadline sweep will route waiting customers to people.");
    if (warningFile) {
      try { writeFileSync(warningFile, warned, { mode: 0o600 }); } catch { /* In-memory suppression still applies. */ }
    }
  }
  // "skipped" means a notification was consumed without a turn, so the caller may move on to the next one at once.
  async function processNext(): Promise<"idle" | "skipped" | "ran"> {
    if (driver && summarized !== day()) {
      try { driver.summarize?.(log); } catch { log("Contact worker usage summary unavailable."); }
      summarized = day();
    }
    const policyEvent = space.readLatest({ stream: "contact-policy:settings" }).at(-1);
    if (!policyEvent?.intent) return "idle";
    if (!driver) { warn(); return "idle"; }
    const event = subscription.next();
    if (!event) return "idle";
    const { id } = event.data as { id: string };
    // Claim before any model call or command. A crash after this point leaves the deadline responsible.
    await space.writeWhenFree(() => subscription.acknowledge(event.seq), { signal: stopping.signal });
    const history = space.read({ stream: event.stream });
    const latest = history.findLast(e => triggers.includes(e.type));
    if (latest?.seq !== event.seq || history.some(e => e.seq > event.seq &&
        ["contact.replied", "contact.escalated", "contact.resolved", "contact.observed"].includes(e.type))) return "skipped";
    const conversation = rebuild(space, contact.projections.conversations).get(id);
    if (!conversation || !contact.awaitsWorker(conversation)) return "skipped";
    const policy = rebuild(space, contact.projections.policy)!;
    const seat = space.read({ stream: "seat:" + policy.seat })[0]?.data as { holder?: string; uncovered?: string } | undefined;
    if (!seat?.holder || seat.uncovered !== "refuse") { warn(); return "idle"; }
    const principal = policyEvent.actor.id;
    const caller = { actor: { id: seat.holder, kind: "agent" as const }, principal };
    async function read(name: string, args: Record<string, unknown>) {
      const result = await api.call(name, args, caller);
      if (!isObject(result) || !("value" in result)) throw new Error("Contact worker read unavailable.");
      return result.value;
    }
    const version = history.at(-1)!.streamVersion;
    const row = await read("contact.conversation", { id }) as ConversationRow | null;
    if (!row || space.streamVersion(event.stream) !== version) return "skipped";
    const task = conversationTask({ seat: policy.seat, type: policy.task, intent: policyEvent.intent.id,
      caseId: "contact-" + event.seq }, row);
    const cap = kernelRecords(space).delegation(seat.holder, principal)?.cap ?? [];
    const grants = cap.filter(type => mandatePermitsField(space, caller.actor.id, principal, {
      seat: task.seat, task: task.type, type, field: "id", value: id, intent: task.intent,
    }));
    if (!grants.includes("contact.reply")) { warn(); return "idle"; }
    let expected = version;
    const factory = driver.worker;
    // A newer customer message makes this turn stale: its commands are refused, and the newer turn owns the reply.
    const superseded = () => space.streamVersion(event.stream) !== expected;
    let outcome: Awaited<ReturnType<typeof contactTurn>>;
    try {
      outcome = await contactTurn({ task, grants, schema: type => kernel.commands.get(type),
      threshold: policy.threshold, windowStart: row.windowStart,
      held: rebuild(space, contact.projections.holds).get(JSON.stringify([task.seat, task.type])),
      propose: async () => {
        const pages = await playbook(read, policy.playbook);
        const card = await read("context.boot", { task: task.caseId }) as WorkerCard;
        if (card.who !== caller.actor.id || card.principal !== principal) throw new Error("Missing worker card.");
        return factory(pages, grants)(task, card);
      },
      command: async (type, input, opts) => {
        const requested = opts.expects?.[event.stream];
        if (requested !== undefined && requested !== expected) return { status: "refused", code: "stale" };
        const result = await api.call(type, { ...opts, id: crypto.randomUUID(), intent: { id: task.intent },
          expects: { ...opts.expects, [event.stream]: expected }, input }, caller);
        if (isObject(result) && Array.isArray(result.events)) {
          for (const e of result.events) if (e.stream === event.stream) expected = e.streamVersion;
        }
        return result;
      },
    });
    } catch (error) {
      if (superseded()) return "ran";
      throw error;
    }
    if (outcome.unavailable && !superseded()) warn();
    return "ran";
  }
  async function tick() {
    if (stopped || active) return active;
    // Work through notifications that need no turn (old or already answered) without waiting a tick for each.
    active = (async () => {
      for (let i = 0; i < 1000 && !stopped; i++) if (await processNext() !== "skipped") return;
    })().catch(() => { if (!stopped) warn(); });
    try { await active; } finally { active = undefined; }
  }
  return { tick, start(interval = 250) {
    void tick();
    const timer = setInterval(tick, interval);
    return async () => { stopped = true; stopping.abort(); clearInterval(timer); await active; };
  } };
}
