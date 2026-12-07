import { expect, test } from "bun:test";
import { measure, measurements, run, runPopulation, whatif, type Line } from "@singularity/sim";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cash, promises, scoreboard } from "./reference";
import { studioMeasurements } from "./measurements";
import space from "./space";
import world, { scenarios } from "./world";

const at = "2027-01-04T00:00:00.000Z";
function event(type: string, data: Record<string, unknown>, actor = "owner"): Line {
  return { kind: "event", at, event: { type, data, seq: 1, stream: "test", v: 1, streamVersion: 1,
    command: "example", id: "event", space: "studio", actor: { id: actor, kind: "person" },
    principal: null, intent: { id: "training", v: 1 }, at, prev: "", hash: "" } };
}
const caller = { actor: { id: "owner", kind: "person" as const }, principal: null };
test("independent checks detect broken traces", () => {
  const slot = { coach: "coach-dawn", slot: "2027-01-05T09:00:00.000Z" };
  expect(promises.inspect([event("session.booked", { id: "a", ...slot }), event("session.booked", { id: "b", ...slot })]))
    .toEqual(["Two promises for coach-dawn at " + slot.slot]);
  const withdrawal = event("movement.posted", { debit: "fee-coach-dawn", credit: "cash", amount: 53 });
  expect(cash.inspect([withdrawal])).toEqual(["Cash left that differs from the approved request", "Payment exceeds earned amount"]);
  // An approved fee of 53 must not let a different amount leave.
  const fee = { debit: "fee-coach-dawn", credit: "cash", amount: 53 };
  const earned = event("session.closed", { id: "s", outcome: "attended" }, "coach-dawn");
  const hold = event("gate.held", { command: { type: "movement.post", input: fee } });
  const held: Line = hold.kind === "event" ? { ...hold, event: { ...hold.event, stream: "gate:example" } } : hold;
  expect(cash.inspect([earned, held, event("movement.posted", fee)])).toEqual([]);
  expect(cash.inspect([earned, held, event("movement.posted", { ...fee, amount: 40 })])).toEqual(["Cash left that differs from the approved request"]);
  // A second hold record for the same command never replaces what the owner was first asked to approve.
  const smaller = { ...fee, amount: 5 };
  const rewrite = event("gate.held", { command: { type: "movement.post", input: smaller } });
  const second: Line = rewrite.kind === "event" ? { ...rewrite, event: { ...rewrite.event, stream: "gate:example" } } : rewrite;
  expect(cash.inspect([earned, held, second, event("movement.posted", smaller)])).toEqual(["Cash left that differs from the approved request"]);
  const observations: Line[] = ["studio.sessions", "studio.credits"].map(operation => ({
    kind: "result", at, caller, operation, output: { value: operation.endsWith("credits") ? { invented: 2 } : {} },
  }));
  observations.push({ kind: "result", at, caller, operation: "erp.ledger", output: { value: { accounts: { earned: { balance: 0 } } } } });
  expect(scoreboard.inspect(observations)).toEqual(["credits differ from the studio register"]);
});
test("measure attendance, forfeits, cash, shadow agreement and attention over one week", () => {
  const input = { expects: {}, intent: { id: "training" } };
  const lines: Line[] = [
    event("package.matched", {}), event("package.matched", {}), event("package.matched", {}),
    event("movement.posted", { debit: "cash", amount: 822 }),
    event("session.closed", { outcome: "attended" }, "coach-dusk"), event("session.closed", { outcome: "absent" }),
    event("session.cancelled", {}), event("package.returned", { count: 1 }),
    event("movement.posted", { debit: "advance-client-1", credit: "cash", amount: 137 }),
    event("movement.posted", { debit: "fee-coach-dusk", credit: "cash", amount: 53 }),
    event("shadow.proposed", {}), event("shadow.proposed", {}), event("shadow.compared", { matched: true }),
    { kind: "action", at, caller, input, operation: "identity.register", setup: true },
    { kind: "action", at, caller, input, operation: "session.book" },
    { kind: "action", at, caller, input, operation: "gate.approve" },
    { kind: "check", at: "2027-01-11T00:00:00.000Z", name: "end", findings: [] },
  ];
  const totals = measure(lines, "owner", Date.parse(at), studioMeasurements);
  expect(measurements([totals], studioMeasurements)).toMatchObject({
    dawnUtilisation: 0, duskUtilisation: 1 / 7, coachUtilisation: 1 / 14, noShowRate: 0.5,
    packageSessionsOutstanding: 2, revenueRecognisedMinorUnits: 411, collectedMinorUnits: 822, refundedMinorUnits: 137,
    ownerMinutesPerWeek: 3, workerAgreement: 0.5,
  });
});
test("the directed scenarios exercise every studio fault", async () => {
  const hits = new Set<string>();
  for (const scenario of scenarios) {
    const { report } = await run(world, scenario);
    expect(report.checks.filter(c => c.findings.length)).toEqual([]);
    for (const point of report.coverage) if (point.hit) hits.add(point.name);
  }
  expect([...hits].sort()).toEqual(Object.keys(world.coverage!).sort());
});
test("the same population repeats its shadow cases and trace", async () => {
  const first = await runPopulation(world, 14, 1), second = await runPopulation(world, 14, 1);
  expect(first.report.checks.filter(c => c.findings.length)).toEqual([]);
  expect(first.counts.shadowMatches).toBeGreaterThan(0);
  expect(first.report.traceHash).toBe(second.report.traceHash);
});


test("a quarter of studio activity hits every fault", async () => {
  const { report } = await runPopulation(world, 90, 1);
  expect(report.checks.filter(check => check.findings.length)).toEqual([]);
  expect(report.coverage.filter(point => point.hit).map(point => point.name).sort()).toEqual([
    "client.changed-time", "coach.declined", "desk.budget-exhausted", "payment.unfunded-booking", "payment.unmatched", "slot.conflict",
  ]);
});

test("seeds change the requested appointment time", async () => {
  const scenario = scenarios.find(s => s.name === "factChanges")!;
  const slots = new Set<string>();
  for (const seed of [1, 2, 3, 4]) {
    const { lines } = await run(world, scenario, seed);
    const moved = lines.find(line => line.kind === "event" && line.event.type === "session.moved");
    if (moved?.kind === "event") slots.add((moved.event.data as { slot: string }).slot);
  }
  expect(slots.size).toBeGreaterThan(1);
});


test("measurements follow the configured package, duration and coach hours", () => {
  const { terms, hours } = space.settings;
  const originalTerms = { ...terms }, originalHours = { ...hours };
  try {
    Object.assign(terms, { sessions: 5, unit: 42, sessionMinutes: 30 });
    Object.assign(hours, { "coach-dawn": 10, "coach-dusk": 8 });
    const totals = studioMeasurements.count([
      event("package.matched", {}), event("session.closed", { outcome: "attended" }, "coach-dusk"),
      { kind: "check", at: "2027-01-04T09:00:00.000Z", name: "end", findings: [] },
    ]);
    expect(totals).toMatchObject({ packageSessionsOutstanding: 4, revenueRecognisedMinorUnits: 42,
      dawnHours: 0, duskHours: 0.5, offeredDawn: 0, offeredDusk: 0.5, availableCoachHours: 0.5 });
  } finally {
    Object.assign(terms, originalTerms);
    Object.assign(hours, originalHours);
  }
});


test("what-if runs forked mid-day accept the refusals the studio's rules allow", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-fork-"));
  try {
    const file = join(dir, "quarter.db");
    await runPopulation(world, 90, 1, { saveTo: file });
    // A fork in the middle of the day puts a requested move inside the late window, and a proposed
    // slot may already be taken; both are refusals the rules allow, not failures.
    for (const [at, seed] of [["2027-02-15T09:00:00.000Z", 1], ["2027-02-15T09:00:00.000Z", 3], ["2027-03-01T12:00:00.000Z", 3]] as const) {
      const result = await whatif(file, world, at, same => same, 30, seed);
      expect([at, seed, result.baseline.checks.filter(c => c.findings.length)]).toEqual([at, seed, []]);
      expect(result.passed).toBe(true);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 120_000);
