import { inject, runWorker, refused, scenario, type Check, type Step } from "@singularity/sim";
import { isObject } from "@singularity/kernel";
import { approve, buySupply, day, hour, postDeposit, submit } from "./actors";

import { contactScenarios, setupDesk } from "./contact";
import { dispatchCheck } from "./reference";

const date = "2027-02-14";
const unit = "light-kit";
const first = "request-a";
const second = "request-b";
function step(actor: string, run: Step["run"], after = 0): Step { return { actor, run, after }; }
function action(actor: string, operation: string, input: unknown, intent: string,
  options?: Parameters<typeof submit>[4], after = 0) {
  return step(actor, ctx => submit(ctx, operation, input, intent, options), after);
}
const reject = { status: "refused", code: "refused_by_module" };
function inquiry(id: string) {
  return { id, unit, date, customer: "party-" + id, text: "Are lights available for this date?" };
}
function receive(id = first) {
  return action("inbox", "inquiry.receive", inquiry(id), "reply");
}
function prepared(id = first, fault?: Step["fault"]) {
  return [receive(id), action("steward", "quote.prepare", { id, amount: 2400 }, "reply"),
    { ...action("steward", "quote.send", { id }, "reply", { status: "held", expects: { ["inquiry:" + id]: 1 } }), fault }];
}
function invoiced(id = first) {
  return [...prepared(id), step("owner", ctx => approve(ctx, id)),
    action("owner", "account.open", { id: "due:" + id, kind: "receivable", name: "Rental invoice" }, "accounts"),
    action("owner", "movement.post", { id: "invoice-" + id, debit: "due:" + id, credit: "sales", amount: 2400 }, "accounts")];
}
function installment(id = first, label = "deposit", amount = 1200, reference = id) {
  const movement = label + "-" + id;
  return [action("bank", "movement.post", { id: movement, amount, debit: "cash", credit: "due:" + reference },
    "accounts", reference !== id ? reject : undefined),
    action("bank", "payment.match", { id, movement }, "accounts", reference !== id || amount !== 1200 ? reject : undefined)];
}
// A booking that cannot succeed is refused at once, so the owner is never asked to approve it.
function booking(id = first, code?: string) {
  if (code) return [action("owner", "booking.confirm", { id }, "capacity", { status: "refused", code })];
  return [action("owner", "booking.confirm", { id }, "capacity", { status: "held" }), step("owner", ctx => approve(ctx, id))];
}
function misreferenced(id: string, reference: string) {
  const movement = "deposit-" + id;
  return [inject("wrongReference", action("bank", "movement.post", { id: movement, amount: 1200, debit: "cash", credit: "due:" + reference }, "accounts")),
    action("bank", "payment.match", { id, movement }, "accounts", reject)];
}
const funded = (id = first) => [...invoiced(id), ...installment(id)];
const booked = [...funded(), ...booking()];
const change = action("inbox", "inquiry.reschedule", { id: first, date: "2027-02-21" }, "reply");
function count(type: string, expected = 1, id = first): Check {
  return { name: type + " count " + expected + " for " + id, inspect(lines) {
    const actual = lines.filter(l => l.kind === "event" && l.event.type === type && (l.event.data as { id?: string }).id === id).length;
    return actual === expected ? [] : ["Expected " + expected + ", observed " + actual];
  } };
}
function elapsed(operation: string, actor: string, delay: number): Check {
  return { name: operation + " after delay", inspect(lines) {
    const inquiry = lines.find(l => l.kind === "event" && l.event.stream === "inquiry:" + first);
    return inquiry && lines.some(l => l.kind === "action" && l.operation === operation && l.caller.actor.id === actor &&
      Date.parse(l.at) - Date.parse(inquiry.at) >= delay) ? [] : ["Delayed action was absent"];
  } };
}
function path(name: string, steps: Step[], ...expect: Check[]) {
  return scenario(name, { world: "event-services", seed: 1,
    // Start after the owner has installed roles and intents at time zero.
    steps: [{ ...steps[0], after: 1 }, ...steps.slice(1)], expect });
}
const quoteTask = "quote.prepare";
const salesSeat = "sales-desk";
function startShadow(budget = 3, type = quoteTask, alternatives: string[] = []) {
  return [
  action("owner", "identity.register", { id: "quote-worker", kind: "agent" }, "reply"),
  action("owner", "delegation.grant", { agent: "quote-worker", principal: "owner", cap: [type, ...alternatives, "context.boot"] }, "reply"),
  action("owner", "seat.create", { id: salesSeat, holder: "quote-worker", area: "sales", budget, intents: ["reply"],
    tasks: [{ type, alternatives, mode: "shadow" }], minCases: 2 }, "reply"),
  ];
}
function quoteCase(id: string, shadow: boolean, compare = shadow, testAmount = false) {
  const task = { seat: salesSeat, type: quoteTask, caseId: id };
  return [receive(id), { actor: "quote-worker", fault: testAmount ? { name: "workerWrong" as const } : undefined, async run(ctx) {
    const wrong = testAmount && ctx.fault("workerWrong");
    const [result] = await runWorker(ctx, { ...task, intent: "reply", input: { id } }, task => [{
      caseId: task.caseId, input: wrong ? { id, amount: 0 } : task.input, expects: {},
    }]);
    if (wrong && !shadow && isObject(result) && result.status === "refused" &&
        result.code === "refused_by_module" && result.message === "Proposed amount differs from the price list.") return;
    if (wrong && !shadow) throw new Error("Expected the live worker's amount to be refused.");
    if (!isObject(result) || result.status !== "accepted" || !Array.isArray(result.events) ||
        result.events[0]?.type !== (shadow ? "shadow.proposed" : "quote.prepared")) {
      throw new Error("Unexpected worker result.");
    }
  } } satisfies Step, ...(compare ? [step("owner", async ctx => {
    const result = await ctx.command(quoteTask, { id }, { intent: "reply", task });
    if (!isObject(result) || !Array.isArray(result.events) ||
        !result.events.some(e => e.type === "shadow.compared" && (testAmount || e.data.matched))) {
      throw new Error("Unexpected shadow comparison.");
    }
  })] : [])];
}
function richProposal(type: string, expiresAt?: string) {
  const task = { seat: salesSeat, type, caseId: first };
  return [receive(), step("quote-worker", async ctx => {
    const [result] = await runWorker(ctx, { ...task, intent: "reply", input: { id: first } }, request => [{
      caseId: request.caseId, input: request.input, expects: {}, type: quoteTask, expiresAt,
    }]);
    const event = isObject(result) && Array.isArray(result.events) && result.events[0];
    if (event?.type !== "shadow.proposed" || event.data.proposal.type !== quoteTask ||
        event.data.proposal.expiresAt !== (expiresAt ?? null) || event.data.border !== (type === "quote.send")) {
      throw new Error("Unexpected quote proposal.");
    }
  }), step("owner", async ctx => {
    const result = await ctx.command(quoteTask, { id: first }, { intent: "reply", task });
    if (!isObject(result) || !Array.isArray(result.events) ||
        !result.events.some(e => e.type === "shadow.compared" && e.data.matched)) throw new Error("Expected a matching quote.");
  })];
}
const posting = { id: "purchase:replacement", debit: "supplies", credit: "cash", amount: 550 };
const activate = { id: salesSeat, task: quoteTask };
function mandateScenario(name: string, outside = false, spent = false) {
  const type = "quote.send", seat = "dispatch";
  const mandate = { id: "send", version: 1, seat, intents: ["reply"], expiresAt: "2027-02-01T00:00:00.000Z",
    grants: [{ type, count: 1, conditions: spent ? [] : [{ path: ["id"], op: "eq", value: first }] }] };
  const attempt = (id: string, refused: boolean) => [receive(id), action("steward", "quote.prepare", { id }, "reply"),
    action("quote-worker", type, { id }, "reply", { expects: { ["inquiry:" + id]: 1 }, ...(refused ? { status: "refused", code: "outside_mandate" } : {}) })];
  return path(name, [action("owner", "identity.register", { id: "quote-worker", kind: "agent" }, "reply"),
    action("owner", "delegation.grant", { agent: "quote-worker", principal: "owner", cap: [type] }, "reply"),
    step("owner", async ctx => {
      const created = await ctx.command("seat.create", { id: seat, holder: "quote-worker", area: "dispatch", budget: 3,
        intents: ["reply"], activation: "report", uncovered: "refuse", tasks: [{ type, mode: "shadow" }] }, { intent: "reply" });
      if (!isObject(created) || !Array.isArray(created.events)) throw new Error("Missing seat");
      await submit(ctx, "seat.activate", { id: seat, task: type, report: { address: "evaluation:dispatch", sha256: "b".repeat(64) } }, "reply");
      await submit(ctx, "mandate.grant", { mandate, ...ctx.key!.mandate(created.events[0].spaceId, mandate) }, "reply");
    }), ...attempt(outside ? second : first, outside), ...(spent ? attempt(second, true) : [])],
    count("quote.sent", outside ? 0 : 1, first), count("quote.sent", 0, second));
}
export const scenarios = [
  path("happy-path", [
    action("owner", "party.create", { id: "party-" + first, name: "Sample customer", kind: "person" }, "reply"),
    action("owner", "conversation.open", { id: first, party: "party-" + first }, "reply"),
    action("inbox", "conversation.record", { id: first, text: "Can we book lights?", values: { date, unit } }, "reply"),
    ...booked, ...installment(first, "balance"),
  ], count("booking.confirmed"), count("task.proved"), count("balance.matched"), count("purchase.recorded", 1, "supplies-" + first), { name: "invoice-settled-after-purchase", inspect(lines) {
    const ledger = lines.findLast(l => l.kind === "result" && l.operation === "erp.ledger");
    const books = ledger?.kind === "result" && isObject(ledger.output) && ledger.output.value;
    const invoice = isObject(books) && isObject(books.accounts) && books.accounts["due:" + first];
    return isObject(books) && isObject(books.accounts) && isObject(invoice) && invoice.balance === 0 && isObject(books.accounts.supplies) && books.accounts.supplies.balance === lines.filter(l => l.kind === "event" && l.event.type === "purchase.recorded").length * 450
      ? [] : ["Expected a settled invoice and a recorded supply expense"];
  } }),
  path("dispatch-checklist", [
    action("owner", "project.create", { id: "dispatch", title: "Prepare for dispatch" }, "capacity"),
    action("owner", "task.create", { id: "inspect-lead", definitionOfDone: "Lead tested and labelled",
      project: "dispatch", dueAt: "2027-01-05T09:00:00Z", checklist: ["Test continuity", "Label lead"] }, "capacity"),
    action("owner", "assignment.propose", { id: "inspection", task: "inspect-lead", assignee: "owner" }, "capacity"),
    action("owner", "assignment.confirm", { id: "inspection" }, "capacity"),
    action("owner", "assignment.start", { id: "inspection" }, "capacity"),
    action("owner", "assignment.tick", { id: "inspection", step: "Test continuity" }, "capacity"),
    action("owner", "assignment.tick", { id: "inspection", step: "Label lead" }, "capacity"),
    action("owner", "assignment.complete", { id: "inspection", proof: "Ready for dispatch" }, "capacity"),
    step("owner", async ctx => { await ctx.call("work.project", { id: "dispatch" }); }),
  ], dispatchCheck),
  path("shadow-to-live", [...startShadow(), ...quoteCase(first, true), ...quoteCase(second, true),
    action("owner", "seat.activate", activate, "reply"), ...quoteCase("request-live", false)], count("quote.prepared", 1, "request-live")),
  path("shadow-alternative", [...startShadow(1, "quote.send", [quoteTask]), ...richProposal("quote.send")],
    count("quote.prepared"), count("quote.sent", 0)),
  path("shadow-deadline", [...startShadow(), ...richProposal(quoteTask, "2027-02-01T00:00:00.000Z")],
    count("quote.prepared")),
  path("shadow-owned-stream", [
    action("owner", "account.open", { id: "due", name: "Due", kind: "payable" }, "accounts"),
    action("owner", "seat.create", { id: "purchasing", holder: "owner", area: "accounts", budget: 1, intents: ["accounts"],
      tasks: [{ type: "purchase.record", mode: "shadow", streamPrefixes: ["movement:purchase:"] }] }, "accounts"),
    action("owner", "delegation.grant", { agent: "steward", principal: "owner", cap: [quoteTask, "quote.send", "movement.post"] }, "accounts"),
    action("steward", "movement.post", posting, "accounts", { status: "refused", code: "task_restricted" }),
    step("owner", ctx => buySupply(ctx, posting.id, "Replacement lead", posting.amount))],
    refused("movement.post", "task_restricted"), count("movement.posted", 1, posting.id), count("purchase.recorded", 1, posting.id)),
  path("seat-budget", [...startShadow(1), ...quoteCase(first, true), receive(second),
    step("quote-worker", async ctx => {
      const task = { seat: salesSeat, type: quoteTask, caseId: second };
      const result = await ctx.command(quoteTask, { id: second }, { intent: "reply", task });
      if (!isObject(result) || result.code !== "budget_exhausted") throw new Error("Expected a spent seat budget.");
    }), step("quote-worker", async ctx => {
      const task = { seat: salesSeat, type: quoteTask, caseId: second };
      const result = await ctx.command(quoteTask, { id: second }, { intent: "reply", task });
      if (!isObject(result) || result.status !== "accepted") throw new Error("Expected a fresh daily budget.");
    }, day)], refused(quoteTask, "budget_exhausted"), count("quote.prepared", 0, second)),
  path("shadow-ignored", [...startShadow(), ...quoteCase(first, true), ...quoteCase(second, true),
    ...quoteCase("request-ignored", true, false),
    action("owner", "seat.activate", activate, "reply", { status: "refused", code: "insufficient_evidence" })],
    refused("seat.activate", "insufficient_evidence")),
  path("shadow-premature-switch", [...startShadow(), ...quoteCase(first, true),
    action("owner", "seat.activate", activate, "reply", { status: "refused", code: "insufficient_evidence" }),
    ...quoteCase(second, true)], refused("seat.activate", "insufficient_evidence")),
  path("doubleBooking", [...funded(), ...funded(second), ...booking(), ...booking(second, "refused_by_module").map(s => inject("doubleBooking", s))],
    refused("booking.confirm", "refused_by_module"), count("booking.confirmed"), count("booking.confirmed", 0, second)),
  path("factChanges", [...prepared(), inject("factChanges", change), step("owner", ctx => approve(ctx, first, "stale"))], refused("gate.approve", "stale"), count("quote.sent", 0)),
  path("lateApproval", [...prepared(), change, inject("lateApproval", step("owner", ctx => approve(ctx, first, "stale"), 3 * day))], elapsed("gate.approve", "owner", 3 * day), refused("gate.approve", "stale"), count("quote.sent", 0)),
  // The customer pays the first quote's deposit, but quotes the second quote's reference. The money
  // arrives, so the movement is posted, but it cannot be matched to the first quote.
  path("wrongReference", [...invoiced(), ...invoiced(second), ...misreferenced(first, second), ...booking(first, reject.code)],
    refused("payment.match", "refused_by_module"), count("deposit.matched", 0), count("booking.confirmed", 0)),
  path("wrongAmount", [...invoiced(), { ...step("bank", ctx => postDeposit(ctx, first, "deposit-" + first, 1200)), fault: { name: "wrongAmount" } },
    step("owner", async ctx => {
      await ctx.command("booking.confirm", { id: first }, { intent: "capacity" });
    })], refused("payment.match", reject.code), refused("booking.confirm", reject.code), count("deposit.matched", 0), count("booking.confirmed", 0)),
  path("agentOverreach", prepared(first, { name: "agentOverreach", reaction: { actor: "steward", event: "gate.held" } }), refused("gate.approve", "approval_invalid"),
    refused("booking.confirm", "outside_cap"), count("quote.sent", 0)),
  // Both an inquiry and a bank payment notice arrive twice; each is recorded once.
  path("duplicateMessage", [...funded(), inject("duplicateMessage", step("inbox", async ctx => {
    await submit(ctx, "inquiry.receive", inquiry(first), "reply", reject);
  })), inject("duplicateMessage", step("bank", async ctx => {
    await submit(ctx, "payment.match", { id: first, movement: "deposit-" + first }, "accounts", reject);
  }))], count("inquiry.received"), count("deposit.matched"), refused("inquiry.receive", reject.code), refused("payment.match", reject.code)),
  // An overpaid deposit is not matched as the expected deposit either.
  path("overpayment", [...invoiced(), ...installment(first, "deposit", 1201), ...booking(first, reject.code)],
    refused("payment.match", reject.code), count("deposit.matched", 0), count("booking.confirmed", 0)),
  path("lateMessage", [...invoiced(), inject("lateMessage", step("inbox", ctx => submit(ctx, "inquiry.reschedule",
    { id: first, date: "2027-02-07" }, "reply", reject), 2 * day))], elapsed("inquiry.reschedule", "inbox", 2 * day), refused("inquiry.reschedule", "refused_by_module"), count("inquiry.rescheduled", 0)),
  path("staffDeclines", [...booked.slice(0, -1), { ...booked.at(-1)!,
    fault: { name: "staffDeclines", reaction: { actor: "crew", event: "booking.confirmed" } } }],
    count("assignment.rejected"), count("task.proved")),
  path("workerWrong", [...startShadow(4), ...quoteCase(first, true, true, true),
    action("owner", "seat.shadow", activate, "reply"), ...quoteCase(second, true), ...quoteCase("request-third", true),
    action("owner", "seat.activate", activate, "reply"), ...quoteCase("request-live", false, false, true)],
    { name: "shadow mismatch", inspect: lines => lines.some(l => l.kind === "event" && l.event.type === "shadow.compared" && isObject(l.event.data) && l.event.data.matched === false) ? [] : ["Missing shadow mismatch"] }, refused(quoteTask, reject.code), count("quote.prepared", 0, "request-live")),
  path("workerSilent", [{ ...receive("walk-in-waiting"), fault: { name: "workerSilent", reaction: { actor: "steward", event: "inquiry.received" } } }, step("owner", async ctx => {
    const result = await ctx.call("rental.requests", {});
    const row = isObject(result) && isObject(result.value) && result.value["walk-in-waiting"];
    if (!isObject(row)) throw new Error("Expected the unanswered inquiry to be waiting.");
  }, hour),
  // The owner sees the inquiry still waiting and takes it over; nothing is lost.
  step("owner", async ctx => {
    const result = await ctx.call("rental.requests", {});
    const row = isObject(result) && isObject(result.value) && result.value["walk-in-waiting"];
    if (isObject(row) && row.amount === undefined) await submit(ctx, "quote.prepare", { id: "walk-in-waiting", amount: 2400 }, "reply");
  })],
  { name: "owner finds the inquiry waiting", inspect: lines => lines.some(l => l.kind === "result" && l.operation === "rental.requests" &&
    isObject(l.output) && isObject(l.output.value) && isObject(l.output.value["walk-in-waiting"]) && l.output.value["walk-in-waiting"].amount === undefined) ? [] : ["No unanswered inquiry at takeover"] },
  count("inquiry.received", 1, "walk-in-waiting"), count("quote.prepared", 1, "walk-in-waiting")),
  path("deposit-link", [
    ...invoiced(),
    step("owner", async ctx => {
      await setupDesk(ctx, first, "party-" + first, { deposits: "Send the deposit checkout for this quote." },
        undefined, ["erp.conversationopenrequests"], "deposit");
      await submit(ctx, "identity.register", { id: "checkout", kind: "connector" });
      await submit(ctx, "delegation.grant", { agent: "checkout", principal: "owner",
        cap: ["payment.link", "payment.receive"] });
      await submit(ctx, "delegation.grant", { agent: "steward", principal: "owner",
        cap: ["quote.prepare", "quote.send", "payment.request", "deposit.matchrequest"] });
      await submit(ctx, "account.open", { id: "clearing:checkout", kind: "cash", name: "Checkout clearing" }, "accounts");
    }),
    action("steward", "payment.request", { id: first, party: "party-" + first, receivable: "due:" + first,
      reference: first, amount: 1200 }, "accounts"),
    action("checkout", "payment.link", { id: first, url: "https://checkout.example/deposit" }, "accounts"),
    action("inbox", "contact.receive", { id: first, customer: "party-" + first, message: "deposit",
      channel: "mail", text: "How do I pay my deposit?" }, "reply"),
    step("contact-worker", async ctx => {
      const view = await ctx.call("erp.conversationopenrequests", { conversation: first });
      if (!isObject(view) || !isObject(view.value) || !isObject(view.value[first])) throw new Error("Missing deposit.");
      const input = { id: first, message: "deposit", asked: false, kind: "answer",
        text: "Pay your deposit at " + view.value[first].url, sources: [{ id: "deposits", version: 1 }] };
      const [result] = await runWorker(ctx, { seat: "help-desk", type: "contact.reply", intent: "reply",
        caseId: "deposit", input }, () => [{ caseId: "deposit", input, expects: {} }]);
      if (!isObject(result) || result.status !== "accepted") throw new Error("Deposit reply refused.");
    }),
    action("steward", "deposit.matchrequest", { id: first }, "accounts", reject),
    ...[1201, 1200].map(amount => action("checkout", "payment.receive", { payment: "intent-" + amount,
      delivery: "notice-" + amount, request: first, amount, currency: "GTQ", status: "succeeded" }, "accounts")),
  ], { name: "deposit paid and excess routed", inspect(lines) {
    const events = lines.flatMap(line => line.kind === "event" ? [line.event] : []);
    const has = (type: string) => events.filter(e => e.type === type).length === 1;
    return has("deposit.matched") && has("payment.received") && has("payment.unmatched") && has("payment.reviewrouted") &&
      events.some(e => e.type === "contact.replied" && isObject(e.data) &&
        e.data.text === "Pay your deposit at https://checkout.example/deposit") ? [] : ["Missing deposit flow"];
  } }),
  ...contactScenarios,
  mandateScenario("mandate-release"),
  mandateScenario("mandate-outside", true),
  mandateScenario("mandate-spent", false, true),
];
