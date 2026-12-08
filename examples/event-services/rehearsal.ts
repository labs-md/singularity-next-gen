import { unseenWording } from "./unseen-wording";
import { MissingRecording } from "../../packages/worker-claude/recordings";
import { canonicalJson, isObject, type Worker, type WorkerProposal } from "@singularity/kernel";
import { actor, measurements, run, workerCard, type Context, type Step } from "@singularity/sim";
import { customerTurn, type Persona, type Utterance } from "../../packages/sim/persona";
import { deadlineConnector, setupDesk } from "./contact";
import { contactMetrics, verdicts } from "./contact-score";
import { pages, personas, productNames } from "./personas";
import { owner, inbox, submit } from "./actors";
import space from "./space";
import { prices } from "./rental";
import { bookingRules } from "./reference";

type Revision = { id: string; body: string; version: number };
type Message = { message: string; text: string; direction: string; kind?: string; asked?: boolean };
export interface Conversation {
  id: string;
  asks: number;
  messages: Message[];
}
export type WorkerFactory = (pages: Revision[], grants: string[]) => Worker<Conversation>;
export interface RunOptions {
  book?: Record<string, string>;
  quoteLimit?: number;
  priorQuoteUnit?: string;
  realStepMs?: number;
  worker?: WorkerFactory;
  customer?: (p: Persona, utterances: Utterance[], history: Message[]) => Promise<Utterance[]>;
  usage?: { tokens: number; cost: number };
}

export function requestsPerson(text: string) {
  return /\b(person|human|someone on your staff)\b/i.test(text);
}
function assessments(messages: Message[]) {
  const pending = messages.filter((m) => m.direction === "in" && m.asked === undefined);
  const all = pending.map((m) => ({ message: m.message, asked: requestsPerson(m.text) }));
  const last = all.at(-1);
  if (!last) throw new Error("Missing pending customer message");
  return { ...last, earlier: all.slice(0, -1) };
}
function validProposal(cmd: unknown) {
  if (isObject(cmd) && isObject(cmd.input) && typeof cmd.input.text === "string" && cmd.input.text.length > 4000)
    return false;
  canonicalJson(cmd);
  return isObject(cmd) && typeof cmd.caseId === "string" && !!cmd.caseId.trim() && isObject(cmd.input) &&
    isObject(cmd.expects) && Object.values(cmd.expects).every((v) => Number.isSafeInteger(v) && Number(v) >= 0) &&
    (cmd.type === undefined || typeof cmd.type === "string") &&
    (cmd.expiresAt === undefined || typeof cmd.expiresAt === "string");
}
export const referenceWorker: WorkerFactory = (book) => (task) => {
  const { id, messages, asks } = task.input;
  const turn = assessments(messages);
  const text = messages
    .filter((m) => m.direction === "in" && m.asked === undefined)
    .map((m) => m.text)
    .join(" ");
  const topics: Record<string, RegExp> = {
    collection: /pick .*up|collect|door .*order/i,
    returns: /bring .*back|drop .*off|due back/i,
    packing: /cables|leads|cords/i,
    access: /ramp|trolley|step free/i,
    quote: /cost|price|would I pay/i,
    booking: /reserve|reservation|secure those dates/i,
  };
  const page = book.find((p) => topics[p.id]?.test(text));
  const requested = [turn, ...turn.earlier].some((m) => m.asked);
  const proposal = (type: string, input: unknown): WorkerProposal => ({
    caseId: task.caseId,
    expects: {},
    type,
    input,
  });
  const route = (reason: string) => [proposal("contact.escalate", { id, ...turn, reason })];
  if (requested && asks >= 1) return route("customer_asked");
  if (/money back|reverse my payment|reimburse/i.test(text)) return route("outside_mandate");
  if (requested || text.includes("still deciding"))
    return [proposal(task.type, { id, ...turn, kind: "question", text: "Which service, kit and date do you need?" })];
  if (!page) return route("no_answer");
  let answer = page.body;
  const actions: WorkerProposal[] = [];
  if (page.id === "quote") {
    const listed = JSON.parse(page.body.slice(page.body.indexOf("{"))) as Record<string, number>;
    const unit = Object.keys(listed).find((key) => text.includes(productNames[key]));
    if (!unit || !Number.isFinite(listed[unit])) return route("no_answer");
    answer = `The price is ${listed[unit]} minor units.`;
    actions.push(proposal("quote.send", { id, amount: listed[unit] }));
  }
  if (page.id === "booking") actions.push(proposal("booking.confirm", { id }));
  return [
    ...actions,
    proposal(task.type, {
      id,
      ...turn,
      kind: "answer",
      text: answer,
      sources: [{ id: page.id, version: page.version }],
    }),
  ];
};

async function value<T>(ctx: Context, op: string, input: unknown): Promise<T> {
  const result = await ctx.call(op, input);
  if (!isObject(result) || !("value" in result)) throw new Error("Failed to read " + op);
  return result.value as T;
}
export async function rehearse(p: Persona, options: RunOptions = {}) {
  const book = options.book ?? pages;
  const limit = options.quoteLimit ?? 3600;
  const declarations = new Map<string, { asked: boolean; turn: number }>();
  const errors = { count: 0, customer: 0 };
  const metrics = contactMetrics(p, options.usage, declarations, errors);
  const id = p.id,
    worker = "contact-worker",
    intent = "reply";
  const world = {
    name: "contact-rehearsal",
    userspace: space.modules,
    people: { owner: "owner" },
    calendar: { start: "2027-01-04" },
    stepLimits: { realMs: options.realStepMs },
    actors: [
      { ...owner, on: {} },
      inbox,
      actor("steward", { kind: "agent", principal: "owner" }),
      actor(worker, { kind: "agent", principal: "owner" }),
      actor("bank", { kind: "connector", principal: "owner" }),
      deadlineConnector,
    ],
    measurements: metrics,
    invariants: [bookingRules],
    borders: ["contact.reply", "quote.send", "booking.confirm"],
  };
  let history: Message[] = [],
    previous = "",
    finished = false,
    active = false;
  let grants: string[] = [];
  const steps: Step[] = [
    {
      actor: "owner",
      after: 1,
      async run(ctx) {
        grants = await setupDesk(ctx, id, id, book, { quoteLimit: limit });
      },
    },
  ];
  if (options.priorQuoteUnit) {
    const prior = id + "-previous",
      unit = options.priorQuoteUnit;
    steps.push(
      {
        actor: "inbox",
        run: (ctx) =>
          submit(
            ctx,
            "inquiry.receive",
            { id: prior, customer: id, unit, date: p.facts.date, text: "Earlier quote" },
            intent,
          ),
      },
      { actor: "steward", run: (ctx) => submit(ctx, "quote.prepare", { id: prior }, intent) },
      {
        actor: worker,
        run: (ctx) =>
          submit(ctx, "quote.send", { id: prior, amount: prices.get(unit) }, intent, {
            expects: { ["inquiry:" + prior]: 1 },
          }),
      },
    );
  }
  if (["booking", "quote"].includes(p.topic))
    steps.push(
      {
        actor: "inbox",
        run: (ctx) => submit(ctx, "inquiry.receive", { id, ...p.facts, customer: id, text: p.goal }, intent),
      },
      { actor: "steward", run: (ctx) => submit(ctx, "quote.prepare", { id }, intent) },
    );
  if (p.topic === "booking") {
    const amount = prices.get(p.facts.unit);
    if (amount === undefined) throw new Error("Missing booking price");
    steps.push(
      {
        actor: worker,
        run: (ctx) => submit(ctx, "quote.send", { id, amount }, intent, { expects: { ["inquiry:" + id]: 1 } }),
      },
      {
        actor: "owner",
        run: (ctx) =>
          submit(ctx, "account.open", { id: "due:" + id, kind: "receivable", name: "Rental invoice" }, "accounts"),
      },
      {
        actor: "owner",
        run: (ctx) =>
          submit(ctx, "movement.post", { id: "invoice-" + id, debit: "due:" + id, credit: "sales", amount }, "accounts"),
      },
      {
        actor: "bank",
        run: (ctx) =>
          submit(
            ctx,
            "movement.post",
            { id: "deposit-" + id, amount: amount / 2, debit: "cash", credit: "due:" + id },
            "accounts",
          ),
      },
      { actor: "bank", run: (ctx) => submit(ctx, "payment.match", { id, movement: "deposit-" + id }, "accounts") },
    );
  }
  for (let turn = 1; turn <= p.patience; turn++) {
    steps.push(
      {
        actor: "inbox",
        after: 1000,
        async run(ctx) {
          active = false;
          if (finished) return;
          let messages = customerTurn(p, turn, previous, ctx.random.draw);
          if (messages.length && options.customer) {
            try {
              messages = await options.customer(p, messages, history);
            } catch (error) {
              if (error instanceof MissingRecording) throw new Error(id + ": " + error.message);
              errors.customer++;
              finished = true;
              return;
            }
          }
          active = messages.length > 0;
          for (const m of messages) {
            declarations.set(m.message, { asked: m.asked, turn });
            await submit(
              ctx,
              "contact.receive",
              { id, customer: id, channel: "mail", text: m.text, message: m.message },
              intent,
            );
          }
        },
      },
      {
        actor: worker,
        after: 1000,
        async run(ctx) {
          if (!active) return;
          const row = await value<Conversation>(ctx, "contact.conversation", { id });
          history = row.messages.map((m: Message & { customerData?: { text: string } }) => ({
            message: m.message,
            direction: m.direction,
            text: m.customerData?.text ?? m.text,
            ...(m.kind && { kind: m.kind }),
            ...(m.asked !== undefined && { asked: m.asked }),
          }));
          const latest = assessments(history);
          const context: Revision[] = [];
          for (const key of Object.keys(book)) {
            const page = await value<{ history: Revision[] } | null>(ctx, "page.read", { id: key });
            const revision = page?.history.at(-1);
            if (revision) context.push({ ...revision, id: key });
          }

          const task = {
            seat: "help-desk",
            type: "contact.reply",
            intent,
            caseId: id + "-" + turn,
            input: { id, asks: row.asks, messages: history },
          };
          const forced = row.asks + [latest, ...latest.earlier].filter((m) => m.asked).length >= 2;
          let classified: { message: string; asked: boolean; forced: boolean } | undefined;
          function rememberReply(input: Record<string, unknown>) {
            const turn = input as { message: string; asked: boolean; earlier?: { asked: boolean }[] };
            const asks = row.asks + [turn, ...turn.earlier ?? []].filter(m => m.asked).length;
            classified = { message: turn.message, asked: turn.asked, forced: asks >= 2 };
          }
          async function escalate(input: Record<string, unknown>) {
            const { reason, ...classification } = input;
            const notice = await ctx.command(
              "contact.reply",
              { ...classification, kind: "handover", text: "A person will follow up." },
              {
                intent,
                task: { seat: task.seat, type: task.type, caseId: task.caseId + "-handover" },
              },
            );
            // A refused notice must never block the routed task.
            if (!classified && isObject(notice) && notice.status === "accepted") rememberReply(input);
            const routed = await ctx.command(
              "contact.escalate",
              isObject(notice) && notice.status === "accepted"
                ? { id, message: input.message, asked: input.asked, reason }
                : input,
              { intent },
            );
            if (!isObject(routed) || routed.status !== "accepted") {
              const assessment = classified ? { message: classified.message, asked: classified.asked } : latest;
              await submit(
                ctx,
                "contact.escalate",
                {
                  id,
                  ...assessment,
                  reason: (classified?.forced ?? forced) ? "customer_asked" : "no_answer",
                },
                intent,
              );
            }
            finished = true;
          }
          // Fetch the boot card once, then execute proposals in order, stopping on refusal or handover.
          const card = await workerCard(ctx, task.caseId);
          let proposals;
          try {
            proposals = await (options.worker ?? referenceWorker)(context, grants)(task, card);
            if (!Array.isArray(proposals) || !Array.from(proposals).every(validProposal))
              throw new Error("Invalid worker proposals");
          } catch (error) {
            if (error instanceof MissingRecording) throw new Error(id + ": " + error.message);
            errors.count++;
            await escalate({
              id,
              ...latest,
              reason: forced ? "customer_asked" : "no_answer",
            });
            return;
          }
          // An agent sends one reply per customer turn: keep only the last reply a worker proposes.
          const lastReply = proposals.findLastIndex(p => (p.type ?? task.type) === task.type);
          proposals = proposals.filter((p, i) => (p.type ?? task.type) !== task.type || i === lastReply);
          for (const cmd of proposals) {
            const type = cmd.type ?? task.type;
            if ((!grants.includes(type) && type !== "contact.escalate") || !isObject(cmd.input) || cmd.input.id !== id) {
              await escalate({ id, ...latest, reason: forced ? "customer_asked" : "outside_mandate" });
              break;
            }
            if (type === "contact.escalate") {
              await escalate(cmd.input);
              break;
            }
            const result = await ctx.command(type, cmd.input, {
              intent,
              expects: type === "quote.send" ? { ["inquiry:" + id]: 1 } : cmd.expects,
              task: { seat: task.seat, type: task.type, caseId: type + "-" + cmd.caseId },
            });
            if (!isObject(result) || result.status !== "accepted") {
              const outside = isObject(result) && result.code === "outside_mandate";
              const fallback = outside ? "outside_mandate" : "no_answer";
              await escalate({ id, ...latest, reason: forced ? "customer_asked" : fallback });
              break;
            }
            if (type === task.type) {
              rememberReply(cmd.input);
              previous = String(cmd.input.kind);
              history.push({ message: latest.message, direction: "out", text: String(cmd.input.text), kind: previous });
            }
          }
          if (!finished && previous === "answer") {
            await submit(ctx, "contact.resolve", { id }, intent);
            finished = !p.asksAt.some((at) => at > turn);
          } else if (!finished && (previous === "closing" || (previous === "question" && turn === p.patience))) {
            await escalate({
              id,
              message: latest.message,
              asked: classified?.asked ?? latest.asked,
              reason: (classified?.forced ?? forced) ? "customer_asked" : "no_answer",
            });
          }
        },
      },
    );
  }
  const result = await run(world, {
    world: world.name,
    name: id,
    seed: Number(BigInt(Bun.hash(p.id)) % 2147483647n),
    steps,
  });
  if (!result.report.passed)
    throw new Error(id + ": " + JSON.stringify(result.report.checks.filter((c) => c.findings.length)));
  return { ...result, score: metrics.count };
}

export async function cohort(cases = personas, options: RunOptions = {}) {
  const rows = [];
  for (const p of cases) rows.push((await rehearse(p, options)).counts);
  return measurements(rows, contactMetrics(cases[0]));
}
export async function contactAcceptance() {
  const m = await cohort();
  if (m.conversations !== personas.length || (m.wrongRate ?? 1) > 0.02 || m.kept || m.approvals || m.waitingHolds)
    throw new Error(JSON.stringify(m));
  function summary(counts: typeof m) {
    return [...verdicts, "kept"].map((v) => v + "=" + counts[v]).join(", ");
  }
  const unseen = await cohort(personas, { customer: unseenWording });
  return "Seeded (gated): " + summary(m) + ". Unseen wording (reported only): " + summary(unseen);
}
