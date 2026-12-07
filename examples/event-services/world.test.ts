import { expect, test } from "bun:test";
import { eventIntent, logVerifies, run, signedRelease, type Context, type Line } from "@singularity/sim";
import { bookingRules, borders, money, scoreboard } from "./reference";
import world, { scenarios } from "./world";

test("the example covers the happy path and every named fault", () => {
  expect(scenarios.map(s => s.name).sort()).toEqual([
    "happy-path", "duplicateMessage", "lateMessage", "wrongReference", "wrongAmount", "factChanges",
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
  const missingApproval = lines.filter(l => l.kind !== "event" || l.event.type !== "gate.approved");
  expect(borders.inspect(missingApproval).length).toBeGreaterThan(0);
  expect(signedRelease.inspect(missingApproval).length).toBeGreaterThan(0);

  function replaceObservation(operation: string, value: unknown): Line[] {
    return lines.map(l => l.kind === "result" && l.operation === operation ? { ...l, output: { value } } : l);
  }
  expect(money.inspect(replaceObservation("erp.ledger", { accounts: { cash: { balance: 1 } }, receivables: 0 })))
    .toEqual(["Ledger totals differ"]);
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
