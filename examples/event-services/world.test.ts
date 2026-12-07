import { isObject } from "@singularity/kernel";
import { expect, test } from "bun:test";
import { eventIntent, logVerifies, run, signedRelease, type Context, type Line } from "@singularity/sim";
import { bank } from "./actors";
import { bookingRules, borders, money, scoreboard } from "./reference";
import world, { scenarios } from "./world";

test("the example covers the happy path and every named fault", () => {
  expect(scenarios.map(s => s.name).sort()).toEqual([
    "shadow-alternative", "shadow-deadline", "shadow-owned-stream", "seat-budget", "happy-path", "shadow-to-live", "shadow-ignored", "shadow-premature-switch", "duplicateMessage", "lateMessage", "wrongReference", "wrongAmount", "factChanges",
    "lateApproval", "agentOverreach", "workerSilent", "workerWrong", "staffDeclines", "doubleBooking",
  ].sort());
});
for (const scenario of scenarios) {
  test(scenario.name + " satisfies its expectations and repeats exactly", async () => {
    const first = await run(world, scenario, 7);
    const second = await run(world, scenario, 7);
    expect(first.report.checks.filter(check => check.findings.length)).toEqual([]);
    expect(first.report.passed).toBe(true);
    expect(first.report.traceHash).toBe(second.report.traceHash);
  });
}

test("each checker detects a broken trace", async () => {
  const { lines } = await run(world, scenarios[0]);
  const booking = lines.find(l => l.kind === "event" && l.event.type === "booking.confirmed")!;
  if (booking.kind !== "event") throw new Error("Expected a booking");
  expect(bookingRules.inspect([booking, booking])).toContain("Equipment promised twice for [\"2027-02-14\",\"light-kit\"]");
  expect(bookingRules.inspect([booking])).toContain("Missing deposit for request-a");
  expect(eventIntent.inspect([{ ...booking, event: { ...booking.event, intent: null } }])).toHaveLength(1);
  expect(borders.inspect([booking])).toContain("Missing hold for booking.confirmed");
  // Cash leaving the business without a hold must be caught, even when nothing else is wrong.
  const cashOut: Line = { ...booking, event: { ...booking.event, type: "movement.posted", command: "pay-out",
    data: { id: "pay-out", debit: "supplies", credit: "cash", amount: 100 } } };
  expect(borders.inspect([cashOut])).toContain("Missing hold for cash payment");
  const missingApproval = lines.filter(l => l.kind !== "event" || l.event.type !== "gate.approved");
  expect(borders.inspect(missingApproval).length).toBeGreaterThan(0);
  expect(signedRelease.inspect(missingApproval).length).toBeGreaterThan(0);

  function replaceObservation(operation: string, value: unknown): Line[] {
    return lines.map(l => l.kind === "result" && l.operation === operation ? { ...l, output: { value } } : l);
  }
  expect(money.inspect(replaceObservation("erp.ledger", { accounts: { cash: { balance: 1 } }, receivables: 0 })))
    .toEqual(["Ledger totals differ"]);
  // A ledger that balances but holds cash the bank never sent is caught.
  const ledger = lines.findLast(l => l.kind === "result" && l.operation === "erp.ledger")!;
  if (ledger.kind !== "result" || !isObject(ledger.output) || !isObject(ledger.output.value)) throw new Error("Expected a ledger");
  const value = ledger.output.value as { accounts: Record<string, { balance: number; kind: string }>; receivables: number };
  const inflated = { ...value, accounts: { ...value.accounts,
    cash: { ...value.accounts.cash!, balance: value.accounts.cash!.balance + 500 },
    sales: { ...value.accounts.sales!, balance: value.accounts.sales!.balance - 500 } } };
  expect(money.inspect(replaceObservation("erp.ledger", inflated))).toEqual(["Cash does not match what the bank sent"]);
  expect(logVerifies.inspect(replaceObservation("kernel.verifyLog", { ok: false }))).toHaveLength(1);
  expect(scoreboard.inspect(replaceObservation("rental.requests", {}))).toContain("Unexpected or missing inquiry request-a");
});

test("a quote cannot consume an ERP receipt for another open invoice", async () => {
  const double = scenarios.find(s => s.name === "doubleBooking")!;
  const attempt = { actor: "bank", async run(ctx: Context) {
    expect(await ctx.command("payment.match", { id: "request-a", movement: "deposit-request-b" }, { intent: "accounts" }))
      .toMatchObject({ status: "refused", message: "No receipt for this quote reference." });
  } };
  const result = await run(world, { ...double, steps: [...double.steps, attempt] });
  expect(result.report.passed).toBe(true);
});

test("a connector reacting to a purchase cannot post another movement in its family", async () => {
  const attempts: unknown[] = [];
  const reactingBank = { ...bank, on: { ...bank.on, async "purchase.recorded"(ctx: Context) {
    attempts.push(await ctx.command("movement.post", { id: "purchase:follow-up", debit: "supplies",
      credit: "due", amount: 1 }, { intent: "accounts" }));
  } } };
  const actors = world.actors.map(actor => actor === bank ? reactingBank : actor);
  const scenario = scenarios.find(s => s.name === "shadow-owned-stream")!;
  const { report } = await run({ ...world, actors }, scenario, 1);
  expect(attempts).toMatchObject([{ status: "refused", code: "task_restricted" }]);
  expect(report.passed).toBe(true);
});
