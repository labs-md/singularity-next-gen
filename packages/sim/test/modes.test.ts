import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { actor, regress, regressionText, world as defineWorld, runPopulation } from "../index";
import world, { scenarios } from "./world";
import example from "../../../examples/event-services/world";

test("regression visits every seed even after failure and combines observed coverage", async () => {
  const report = await regress({ ...world, coverage: {
    delivered: l => l.kind === "event" && l.event.type === "signal.sent",
    absent: () => false,
  } }, [{ ...scenarios[0], steps: [] }, ...scenarios], 2);
  expect(report.runs).toBe(4);
  expect(report.passed).toBe(false);
  expect(report.rows[0].failures.map(f => f.seed)).toEqual([1, 2]);
  expect(regressionText(report)).toContain("signal-delivered: Missing signal");
  expect(report.rows[1].passed).toBe(2);
  expect(report.coverage).toEqual([{ name: "delivered", hit: true }, { name: "absent", hit: false }]);
  await expect(regress(world, [], 2)).rejects.toThrow();
  await expect(regress(world, scenarios, 0)).rejects.toThrow();
});

test("population stops at the horizon, applies declared rates and reports invariant failures", async () => {
  const day = 86_400_000;
  const result = await runPopulation({ ...world, faults: { lateApproval: 1, workerSilent: 0 }, actors: [
    actor("owner", { start(ctx) {
      if (ctx.fault("lateApproval") && !ctx.fault("workerSilent")) ctx.after(day, async ctx => { await ctx.call("gate.held", {}); });
      ctx.after(day + 1, () => { throw new Error("past horizon"); });
    } }),
  ], invariants: [{ name: "failed", inspect: () => ["broken"] }] }, 1, 7);
  expect(result.report.passed).toBe(false);
  expect(result.lines.at(-1)?.at).toBe("2027-01-02T00:00:00.000Z");
  expect(result.lines.filter(l => l.kind === "action" && l.operation === "gate.held")).toHaveLength(2);
  await expect(runPopulation(world, 0, 1)).rejects.toThrow();
  await expect(runPopulation({ ...world, faults: { workerSilent: 2 } }, 1, 1)).rejects.toThrow();
});
test("households keep arriving across weeks and reproduce the same month", async () => {
  const first = await runPopulation(example, 30, 3);
  expect(first.report.passed).toBe(true);
  expect(first.report.traceHash).toBe((await runPopulation(example, 30, 3)).report.traceHash);
  expect(first.lines.some(l => l.kind === "event" && l.event.type === "inquiry.received" && l.at > "2027-01-25")).toBe(true);
});
test("CLI writes failed regression reports and rejects invalid run lengths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sim-modes-"));
  const invoke = (mode: string, ...args: string[]) => Bun.spawnSync([process.execPath,
    join(import.meta.dir, "../cli.ts"), mode, "--world", join(import.meta.dir, "failing.ts"), "--out", dir, ...args]);
  try {
    const result = invoke("regress", "--seeds", "2");
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("FAIL test (2 runs)");
    const note = "Runs shorter than seven simulated days count toward totals but are excluded from ownerMinutesPerWeek.";
    expect(result.stdout.toString()).toContain(note);
    expect((await Bun.file(join(dir, "report.json")).json()).notes).toContain(note);
    expect(await Bun.file(join(dir, "report.txt")).text()).toBe(result.stdout.toString());
    expect(await Bun.file(join(dir, "report.json")).json()).toMatchObject({ passed: false, runs: 2 });
    expect(invoke("population", "--days", "-1").exitCode).toBe(1);
    expect(invoke("population", "--days", "1", "--space", join(dir, "trace.jsonl")).stderr.toString())
      .toContain("conflicts with the report or trace");
    expect(invoke("regress", "--seeds", "1.5").exitCode).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("unknown faults fail when loading a world", () => {
  expect(() => defineWorld({ ...world, faults: { lateAproval: 0.1 } })).toThrow("Unknown fault");
});

test("an untyped explicit id cannot claim a generated id", async () => {
  const result = await runPopulation({ ...world, actors: [actor("owner", { async start(ctx) {
    await ctx.command("role.set", { id: "first", permits: [] }, { id: 1 as unknown as string });
    await ctx.command("role.set", { id: "second", permits: [] });
  } })] }, 1, 1);
  const ids = result.lines.flatMap(line => line.kind === "action" && line.operation === "role.set"
    ? [(line.input as { id: string }).id] : []);
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
});

test("an occupied snapshot path fails before any actor starts", async () => {
  let started = false;
  const busy = { ...world, actors: [actor("owner", { start() { started = true; } })] };
  await expect(runPopulation(busy, 1, 1, { saveTo: import.meta.path })).rejects.toThrow();
  expect(started).toBe(false);
});

test("world counts and ratios pool observed cases across runs", async () => {
  const result = await regress({ ...world, measurements: {
    countNames: ["delivered", "attempts"],
    count(lines) {
      return { delivered: lines.filter(l => l.kind === "event" && l.event.type === "signal.sent").length,
        attempts: lines.filter(l => l.kind === "action" && l.operation === "signal.send").length };
    },
    ratios: { deliveryRate: ["delivered", "attempts"] },
  } }, scenarios, 2);
  expect(result.measurements).toMatchObject({ delivered: 2, attempts: 2, deliveryRate: 1 });
  expect(result.measurements).not.toHaveProperty("conversion");
});

test("weekly owner time excludes setup even when regular work starts the same day", async () => {
  const result = await runPopulation({ ...world, actors: [actor("owner", {
    async setup(ctx) { await ctx.command("role.set", { id: "first", permits: [] }); },
    async start(ctx) { await ctx.command("role.set", { id: "second", permits: [] }); },
  })] }, 14, 1);
  expect(result.report.measurements).toMatchObject({ setupOwnerMinutes: 2, estimatedOwnerMinutes: 4,
    simulatedWeeks: 2, ownerMinutesPerWeek: 1 });
});

test("an unexpected population answer leaves its trace and all final checks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "failed-population-"));
  try {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../cli.ts"), "population",
      "--world", join(import.meta.dir, "unexpected.ts"), "--out", dir, "--days", "1"]);
    expect(result.exitCode).toBe(1);
    const report = await Bun.file(join(dir, "report.json")).json();
    expect(report.checks).toContainEqual({ name: "actor-work-complete", findings: [expect.stringContaining("unexpected answer")] });
    expect(report.checks).toContainEqual({ name: "log-verifies", findings: [] });
    expect(await Bun.file(join(dir, "trace.jsonl")).text()).toContain("unexpected answer");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("world loading rejects ambiguous counts and missing rate inputs", () => {
  expect(() => defineWorld({ ...world, measurements: {
    countNames: ["cases"], count() { throw new Error("Counter ran during load"); },
  } })).not.toThrow();
  expect(() => defineWorld({ ...world, measurements: { countNames: ["approvals"],
    count: (lines): Record<string, number> => lines.length ? { approvals: 7 } : {} } })).toThrow("approvals");
  expect(() => defineWorld({ ...world, measurements: {
    countNames: ["cases"], count: () => ({ cases: 0 }), ratios: { share: ["missing", "cases"] },
  } })).toThrow("missing");
});
