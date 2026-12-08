import { isObject } from "@singularity/kernel";
import { actor } from "@singularity/sim";
import { deadlineActor, deadlineCap, defaultIntervalMs, sweepDeadline } from "../../packages/modules/contact/deadline";
import { runWorker, scenario, type Context, type Step } from "@singularity/sim";
import { submit } from "./actors";
import { contactOutcome } from "./reference";

const id = "lantern-help",
  customer = "lantern-visitor",
  seat = "help-desk",
  type = "contact.reply";
const task = { seat, type };
const worker = "contact-worker";
const guide = "collection-guide";
const cap = [
  type,
  "contact.escalate",
  "contact.resolve",
  "contact.conversation",
  "page.read",
  "context.boot",
  "quote.send",
];
const intent = "reply";
// Empty ticks have no effect. Wake on the next interval boundary when contact work changes,
// then keep ticking while the queue has pending conversations.
const scheduled = new WeakSet<Context>();
function wake(ctx: Context) {
  if (scheduled.has(ctx)) return;
  scheduled.add(ctx);
  ctx.after(defaultIntervalMs - (ctx.now().getTime() % defaultIntervalMs), async (ctx) => {
    scheduled.delete(ctx);
    const pending = await sweepDeadline(
      () => ctx.call("contact.queue", {}),
      (id) => ctx.command("contact.escalate", { id, timeout: true }, { intent }),
      (error) => {
        throw error;
      },
    );
    if (pending) wake(ctx);
  });
}
export const deadlineConnector = actor(deadlineActor.id, {
  kind: deadlineActor.kind,
  principal: "owner",
  on: {
    "contact.configured": wake,
    "contact.received": wake,
    "contact.replied": wake,
    "contact.undelivered": wake,
    "contact.holdset": wake,
    "contact.returned": wake,
  },
});

export async function setupDesk(
  ctx: Context,
  id: string,
  customer: string,
  pages: Record<string, string>,
  options: { quoteLimit?: number; replyMessage?: string; generalReply?: boolean; role?: string;
    dailyReplies?: number; expiresAt?: string } = {},
) {
  await submit(ctx, "identity.register", deadlineActor);
  await submit(ctx, "delegation.grant", { agent: deadlineActor.id, principal: "owner", cap: deadlineCap });

  const { quoteLimit, replyMessage, generalReply } = options;
  const actions = quoteLimit === undefined ? [] : ["booking.confirm"];
  await submit(ctx, "identity.register", { id: worker, kind: "agent" });
  await submit(ctx, "delegation.grant", { agent: worker, principal: "owner",
    cap: [...cap, ...actions] });
  await submit(ctx, "delegation.grant", {
    agent: "inbox",
    principal: "owner",
    cap: ["contact.receive", "inquiry.receive"],
  });
  const readRoles = options.role ? [options.role] : [];
  await submit(ctx, "page.create", { id: "playbook", title: "Lantern Rental playbook", body: "", readRoles }, intent);
  for (const [page, body] of Object.entries(pages)) {
    await submit(ctx, "page.create", { id: page, parent: "playbook", title: page, body, readRoles }, intent);
  }
  await submit(ctx, "party.create", { id: customer, name: "Visitor", kind: "person" }, intent);
  await submit(ctx, "conversation.open", { id, party: customer }, intent);
  const created = await ctx.command(
    "seat.create",
    {
      id: seat,
      area: "Customer support",
      holder: worker,
      budget: options.dailyReplies ?? 20,
      intents: [intent],
      activation: "report",
      uncovered: "refuse",
      tasks: [{ type, alternatives: ["contact.resolve", "quote.send", ...actions], mode: "shadow" }],
    },
    { intent },
  );
  if (!isObject(created) || !Array.isArray(created.events)) throw new Error("Expected a contact seat.");
  const report = "Scripted collection and handover evaluation";
  await submit(
    ctx,
    "seat.activate",
    {
      id: seat,
      task: type,
      report: { address: "evaluation:help-desk", sha256: new Bun.CryptoHasher("sha256").update(report).digest("hex") },
    },
    intent,
  );
  const replyConditions = generalReply ? [] : [{ path: ["id"], op: "eq", value: id }];
  if (replyMessage !== undefined) replyConditions.push({ path: ["message"], op: "eq", value: replyMessage });
  const mandate = {
    id: seat,
    version: 1,
    seat,
    intents: [intent],
    expiresAt: options.expiresAt ?? "2027-02-01T00:00:00.000Z",
    grants: [
      { type, count: options.dailyReplies ?? (replyMessage === undefined ? 10 : 1), conditions: replyConditions },
      ...actions.map((type) => ({ type, count: options.dailyReplies ?? 1, conditions: generalReply ? [] : [{ path: ["id"], op: "eq", value: id }] })),
      ...(quoteLimit === undefined
        ? []
        : [
            {
              type: "quote.send",
              count: options.dailyReplies ?? 10,
              conditions: [{ path: ["amount"], op: "gte", value: 1 }],
              sum: { path: ["amount"], max: quoteLimit },
            },
          ]),
    ],
  };
  if (!ctx.key || !created.events[0]) throw new Error("Missing signing key or seat creation event");
  await submit(ctx, "mandate.grant", { mandate, ...ctx.key.mandate(created.events[0].spaceId, mandate) }, intent);
  await submit(
    ctx,
    "contact.configure",
    { seat, task: type, role: options.role ?? "owner", playbook: "playbook", quietMs: 3600000 },
    intent,
  );
  return mandate.grants.map((grant) => grant.type);
}
const cases = [
  "silent",
  "undelivered",
  "solved",
  "duplicate",
  "reopen",
  "takeover",
  "no_answer",
  "outside_mandate",
  "customer_asked",
  "declined",
  "quality_hold",
  "notice_refused",
];
export const contactScenarios = cases.map((name) => {
  const steps: Step[] = [
    {
      actor: "owner",
      after: 1,
      async run(ctx) {
        await setupDesk(ctx, id, customer, { [guide]: "Collect equipment at the side entrance." });
        if (name === "undelivered") await submit(ctx, "delegation.grant", { agent: "inbox", principal: "owner",
          cap: ["contact.receive", "contact.delivery", "contact.conversation"] });
      },
    },
  ];
  const facts = {
    topic: name === "no_answer" || name === "takeover" || name === "notice_refused" ? "repairs" : "collection",
    wantsQuote: name === "outside_mandate",
    declined: name === "declined",
    asked: name === "customer_asked",
    hold: name === "quality_hold",
    reopen: name === "reopen",
    takeover: name === "takeover",
  };
  if (facts.hold)
    steps.push({ actor: "owner", run: (ctx) => submit(ctx, "contact.sethold", { seat, task: type, held: true }, intent) });
  if (facts.wantsQuote) {
    steps.push(
      {
        actor: "inbox",
        run: (ctx) =>
          submit(
            ctx,
            "inquiry.receive",
            { id, unit: "light-kit", date: "2027-02-14", customer, text: "Quote requested." },
            intent,
          ),
      },
      { actor: "steward", run: (ctx) => submit(ctx, "quote.prepare", { id }, intent) },
    );
  }
  function turn(message: string) {
    let text = "Where can I collect the equipment?";
    if (facts.asked) text = "I need a person.";
    if (facts.wantsQuote) text = "Please send a price.";
    if (facts.declined) text = "Please stop assisting me.";
    if (facts.topic === "repairs") text = "Can you repair this?";
    const input = { id, channel: name === "undelivered" ? "inbox" : "mail", customer, message, text };
    const inbound: Step = { actor: "inbox", run: (ctx) => submit(ctx, "contact.receive", input, intent) };
    steps.push(inbound);
    if (name === "silent") return;
    if (name === "duplicate") steps.push(inbound);
    // A person can revoke the mandate between reading the case and submitting the handover notice.
    let beforeRevocation: unknown;
    if (name === "notice_refused") {
      steps.push({ actor: worker, async run(ctx) {
        beforeRevocation = await ctx.call("contact.conversation", { id });
      } });
      steps.push({ actor: "owner", run: ctx => submit(ctx, "mandate.revoke", { id: seat, version: 1 }, intent) });
    }
    steps.push({
      actor: worker,
      async run(ctx) {
        const view = beforeRevocation ?? await ctx.call("contact.conversation", { id });
        if (!isObject(view) || !isObject(view.value) || !Array.isArray(view.value.messages))
          throw new Error("Missing customer message.");
        const row = view.value;
        const inbound = view.value.messages.at(-1)?.customerData.text ?? "";
        const asked = inbound.includes("person");
        let reason: string | undefined;
        if (asked && row.asks === 1) reason = "customer_asked";
        if (facts.hold) reason = "quality_hold";
        if (inbound.includes("stop")) reason = "declined";
        if (inbound.includes("repair")) reason = "no_answer";
        if (inbound.includes("price")) {
          await submit(ctx, "quote.send", { id }, intent, {
            status: "refused",
            code: "outside_mandate",
            expects: { ["inquiry:" + id]: 1 },
          });
          reason = "outside_mandate";
        }
        let kind = "answer",
          reply = "Collect equipment at the side entrance.";
        if (asked) {
          kind = "question";
          reply = "Can I help with collection?";
        }
        if (reason) {
          kind = "handover";
          reply = "A person will follow up.";
        }
        const latest = { id, message, asked };
        const response = {
          ...latest,
          kind,
          text: reply,
          ...(kind === "answer" && { sources: [{ id: guide, version: 1 }] }),
        };
        const [result] = await runWorker(ctx, { ...task, intent, caseId: message, input: response }, (request) => [
          {
            caseId: message,
            input: request.input,
            expects: {},
          },
        ]);
        if (isObject(result) && result.status === "refused") {
          await submit(ctx, "contact.escalate", { ...latest, reason: reason ?? "outside_mandate" }, intent);
          return;
        }
        if (!isObject(result) || result.status !== "accepted")
          throw new Error("Contact reply failed: " + JSON.stringify(result));
        if (reason) await submit(ctx, "contact.escalate", { ...latest, reason }, intent);
        else if (kind === "answer") await submit(ctx, "contact.resolve", { id }, intent);
      },
    });
  }
  turn("first");
  if (name === "undelivered") steps.push({ actor: "inbox", async run(ctx) {
    const view = await ctx.call("contact.conversation", { id });
    if (!isObject(view) || !isObject(view.value) || typeof view.value.lastReply !== "number") throw new Error("Missing reply");
    const reply = view.value.lastReply;
    await submit(ctx, "contact.delivery", { id, reply, status: "failed", reason: "delivery_failed" }, intent);
  } });
  if (facts.asked || facts.reopen) turn("second");
  if (facts.takeover)
    steps.push({
      actor: "owner",
      async run(ctx) {
        const view = await ctx.call("contact.conversation", { id });
        if (!isObject(view) || !isObject(view.value)) throw new Error("Missing routed task.");
        await submit(ctx, "assignment.propose", { id, task: view.value.task, assignee: "owner" }, intent);
        await submit(ctx, "assignment.confirm", { id }, intent);
        await submit(ctx, "contact.takeover", { id, assignment: id }, intent);
        await submit(ctx, "contact.resolve", { id }, intent);
      },
    });
  return scenario("contact-" + name, {
    world: "event-services",
    seed: 1,
    steps,
    expect:
      (name === "silent" || name === "undelivered")
        ? [
            {
              name: "scheduled handover within one interval",
              inspect(lines) {
                const events = lines.flatMap((line) => (line.kind === "event" ? [line.event] : []));
                const received = events.find((event) => event.type ===
                  (name === "undelivered" ? "contact.undelivered" : "contact.received"));
                const routed = events.filter((event) => event.type === "task.routed");
                if (!received || routed.length !== 1 || routed[0]!.actor.id !== deadlineActor.id)
                  return ["Missing scheduled handover"];
                const elapsed = Date.parse(routed[0]!.at) - Date.parse(received.at);
                const policy = events.find((e) => e.type === "contact.configured")?.data;
                if (!isObject(policy) || typeof policy.handoverMs !== "number") return ["Missing deadline policy"];
                return elapsed >= policy.handoverMs && elapsed <= policy.handoverMs + defaultIntervalMs
                  ? []
                  : ["Handover outside the deadline"];
              },
            },
          ]
        : [contactOutcome(facts)],
  });
});

const sharedCustomers = [id, "second", "third"];
async function checkConversation(ctx: Context, id: string, readable: boolean) {
  const view = await ctx.call("contact.conversation", { id });
  if (!isObject(view) || (readable ? !isObject(view.value) || view.value.id !== id : view.code !== "task_restricted"))
    throw new Error("Unexpected conversation access for " + id);
}
contactScenarios.push(scenario("contact-shared-desk", {
  world: "event-services", seed: 1,
  steps: [
    { actor: "owner", after: 1, async run(ctx) {
      await setupDesk(ctx, id, customer, {}, { generalReply: true });
      for (const item of sharedCustomers.slice(1)) {
        await submit(ctx, "party.create", { id: item, name: item, kind: "person" }, intent);
        await submit(ctx, "conversation.open", { id: item, party: item }, intent);
      }
    } },
    { actor: "inbox", async run(ctx) {
      for (const item of sharedCustomers) {
        await submit(ctx, "contact.receive", { id: item, customer: item === id ? customer : item,
          channel: "mail", message: item, text: "Can you help?" }, intent);
      }
    } },
    { actor: worker, async run(ctx) {
      for (const item of sharedCustomers) await checkConversation(ctx, item, true);
      for (const item of [id, "second"]) {
        await submit(ctx, "contact.reply", { id: item, message: item, asked: false, kind: "question",
          text: "What do you need?" }, intent);
        await checkConversation(ctx, item, false);
      }
      await submit(ctx, "contact.resolve", { id }, intent);
      await submit(ctx, "contact.escalate",
        { id: "third", message: "third", asked: false, reason: "no_answer" }, intent);
      for (const item of sharedCustomers) await checkConversation(ctx, item, false);
    } },
    { actor: "owner", async run(ctx) {
      const view = await ctx.call("contact.conversation", { id: "third" });
      if (!isObject(view) || !isObject(view.value)) throw new Error("Missing handover task.");
      await submit(ctx, "assignment.propose", { id: "take-third", task: view.value.task, assignee: "owner" }, intent);
      await submit(ctx, "assignment.confirm", { id: "take-third" }, intent);
      await submit(ctx, "contact.takeover", { id: "third", assignment: "take-third" }, intent);
    } },
    { actor: worker, run: ctx => checkConversation(ctx, "third", false) },
  ],
}));
