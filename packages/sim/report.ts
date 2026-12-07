import type { Coverage } from "./coverage";
import type { measurements } from "./measure";

interface Statistics {
  coverage: Coverage[];
  measurements: ReturnType<typeof measurements>;
}
export function statisticsText(stats: Statistics) {
  return ["Coverage", ...stats.coverage.map(p => (p.hit ? "hit    " : "missed ") + p.name),
    "Measurements", ...Object.entries(stats.measurements).map(([key, value]) => key + "  " + (value ?? "n/a"))];
}
export interface Report extends Statistics {
  world: string;
  scenario: string;
  seed: number;
  traceHash: string;
  passed: boolean;
  checks: { name: string; findings: readonly string[]; vacuous?: boolean }[];
}
export function reportText(report: Report) {
  return [
    (report.passed ? "PASS " : "FAIL ") + report.world + " / " + report.scenario + " (seed " + report.seed + ")",
    "Trace SHA-256 " + report.traceHash,
    ...report.checks.flatMap(check => [check.name + (check.findings.length ? " failed" : check.vacuous ? " passed (not exercised)" : " passed"),
      ...check.findings.map(message => "  " + message)]),
    ...statisticsText(report),
  ].join("\n") + "\n";
}
