import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { actor, regress, runPopulation } from "../index";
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
  expect(report.rows[1].passed).toBe(2);
  expect(report.coverage).toEqual([{ name: "delivered", hit: true }, { name: "absent", hit: false }]);
  await expect(regress(world, [], 2)).rejects.toThrow();
  await expect(regress(world, scenarios, 0)).rejects.toThrow();
});

test("population stops at the horizon, applies declared rates and reports invariant failures", async () => {
  const day = 86_400_000;
  const result = await runPopulation({ ...world, faults: { always: 1, never: 0 }, actors: [
    actor("owner", { start(ctx) {
      if (ctx.fault("always") && !ctx.fault("never")) ctx.after(day, async ctx => { await ctx.call("gate.held", {}); });
      ctx.after(day + 1, () => { throw new Error("past horizon"); });
    } }),
  ], invariants: [{ name: "failed", inspect: () => ["broken"] }] }, 1, 7);
  expect(result.report.passed).toBe(false);
  expect(result.lines.at(-1)?.at).toBe("2027-01-02T00:00:00.000Z");
  expect(result.lines.filter(l => l.kind === "action" && l.operation === "gate.held")).toHaveLength(2);
  await expect(runPopulation(world, 0, 1)).rejects.toThrow();
  await expect(runPopulation({ ...world, faults: { invalid: 2 } }, 1, 1)).rejects.toThrow();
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
    expect(await Bun.file(join(dir, "report.txt")).text()).toBe(result.stdout.toString());
    expect(await Bun.file(join(dir, "report.json")).json()).toMatchObject({ passed: false, runs: 2 });
    expect(invoke("population", "--days", "-1").exitCode).toBe(1);
    expect(invoke("regress", "--seeds", "1.5").exitCode).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
