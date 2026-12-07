import { run } from "./runner";
import { measurements, type Counts } from "./measure";
import { statisticsText } from "./report";
import type { Scenario } from "./scenario";
import type { World } from "./world";

export async function regress(world: World, scenarios: readonly Scenario[], seeds = 10) {
  if (!Number.isSafeInteger(seeds) || seeds < 1) throw new Error("Expected a positive seed count");
  if (!scenarios.length) throw new Error("No scenarios to run");
  const hit = new Set<string>();
  const totals: Counts[] = [];
  const rows = [];
  for (const scenario of scenarios) {
    const failures: { seed: number; findings: string[] }[] = [];
    for (let seed = 1; seed <= seeds; seed++) {
      try {
        const { report, counts } = await run(world, scenario, seed);
        for (const p of report.coverage) if (p.hit) hit.add(p.name);
        totals.push(counts);
        if (!report.passed) failures.push({ seed, findings: report.checks.flatMap(c => c.findings.map(f => c.name + ": " + f)) });
      } catch (error) {
        failures.push({ seed, findings: [String(error)] });
      }
    }
    rows.push({ scenario: scenario.name, passed: seeds - failures.length, failures });
  }
  return { world: world.name, seeds, runs: seeds * rows.length, passed: rows.every(r => !r.failures.length), rows,
    notes: totals.some(row => row.simulatedWeeks < 1)
      ? ["Runs shorter than seven simulated days count toward totals but are excluded from ownerMinutesPerWeek."] : [],
    coverage: Object.keys(world.coverage ?? {}).map(name => ({ name, hit: hit.has(name) })),
    measurements: measurements(totals, world.measurements) };
}

export function regressionText(report: Awaited<ReturnType<typeof regress>>) {
  return [(report.passed ? "PASS " : "FAIL ") + report.world + " (" + report.runs + " runs)",
    "Scenario\tPassed\tFailed", ...report.rows.flatMap(r => [
      [r.scenario, r.passed, r.failures.length].join("\t"),
      ...r.failures.map(f => "  seed " + f.seed + ": " + f.findings.join(", ")),
    ]), ...statisticsText(report), ...report.notes].join("\n") + "\n";
}
