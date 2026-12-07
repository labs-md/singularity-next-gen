import { actor, run, runPopulation, type Context } from "../packages/sim";
import world from "../packages/sim/test/world";
import { expect, test } from "bun:test";
import { faultEvidence, periodFailures, measurePart, summarize } from "./acceptance-report";

test("a failed part fails acceptance", async () => {
  const part = await measurePart("Verify", async () => { throw new Error("check failed"); });
  expect(summarize([part]).passed).toBe(false);
  expect(part.evidence).toBe("check failed");
});

test("a skipped deploy proof keeps its reason", async () => {
  const part = await measurePart("Deploy", async () => { throw new Error("unexpected run"); }, "bash is missing");
  expect(part.status).toBe("SKIP");
  expect(summarize([part]).passed).toBe(true);
  expect(summarize([part]).text).toContain("bash is missing");
});

test("quarter acceptance fails when a declared milestone never occurs", async () => {
  const { populationPeriod } = await import("./population-acceptance");
  const silent = { ...world, milestones: { job: "task.proved" }, actors: [] };
  await expect(populationPeriod(silent, 90, 1)).rejects.toThrow("test seed 1 missing job");
});

const name = "workerSilent";
const scenario = { world: world.name, name: "unrelated title", seed: 7, steps: [] };

test("a matching cover point alone is no fault evidence", async () => {
  const result = await run({ ...world, coverage: { [name]: () => true } }, scenario);
  expect(result.report.coverage[0]?.hit).toBe(true);
  expect(faultEvidence(result)).toEqual([]);
});

test("a directed fault applies only to the targeted actor and step", async () => {
  const draws: boolean[] = [];
  const draw = (ctx: Context) => { draws.push(ctx.fault(name)); };
  const actors = [actor("owner", { start: draw }), actor("visitor", { start: draw })];
  const result = await run({ ...world, actors }, { ...scenario, steps: [
    { actor: "owner", after: 1, fault: { name }, run: draw }, { actor: "owner", run: draw },
  ] });
  expect(draws).toEqual([false, false, true, false]);
  expect(faultEvidence(result)).toMatchObject([{ actor: "owner", name, task: "step 1" }]);
});

test("a failed invariant disqualifies an observed population fault", async () => {
  const result = await runPopulation({ ...world, faults: { [name]: 1 },
    actors: [actor("owner", { start(ctx) { ctx.fault(name); } })],
    invariants: [{ name: "broken", inspect: () => ["failure"] }],
  }, 30, 7);
  expect(result.lines.filter(l => l.kind === "fault")).toMatchObject([{ name, actor: "owner" }]);
  expect(faultEvidence(result)).toEqual([]);
});

test("a missing monthly milestone identifies the world and seed", async () => {
  const result = await runPopulation(world, 30, 7);
  expect(result.report.passed).toBe(true);
  expect(periodFailures({ job: "task.proved" }, result)).toEqual(["test seed 7 missing job"]);
});
