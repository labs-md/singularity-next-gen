export interface Report {
  world: string;
  scenario: string;
  seed: number;
  traceHash: string;
  passed: boolean;
  checks: { name: string; findings: readonly string[] }[];
}
export function reportText(report: Report) {
  return [
    (report.passed ? "PASS " : "FAIL ") + report.world + " / " + report.scenario + " (seed " + report.seed + ")",
    "Trace SHA-256 " + report.traceHash,
    ...report.checks.flatMap(check => [check.name + (check.findings.length ? " failed" : " passed"),
      ...check.findings.map(message => "  " + message)]),
  ].join("\n") + "\n";
}
