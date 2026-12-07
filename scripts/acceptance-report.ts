import type { run } from "../packages/sim/runner";

type Result = Awaited<ReturnType<typeof run>>;

export function faultEvidence({ report, lines }: Result) {
  return report.passed ? lines.filter(line => line.kind === "fault") : [];
}

export function periodFailures(milestones: Readonly<Record<string, string>>, { report, lines }: Result) {
  const prefix = report.world + " seed " + report.seed + " ";
  const events = new Set(lines.flatMap(l => l.kind === "event" && !l.historical ? [l.event.type] : []));
  return [...report.checks.flatMap(c => c.findings.map(f => prefix + c.name + ": " + f)),
    ...Object.entries(milestones).filter(([, type]) => !events.has(type)).map(([name]) => prefix + "missing " + name)];
}

export type Part = { name: string; status: "PASS" | "FAIL" | "SKIP"; evidence: string; ms: number };

export async function measurePart(name: string, run: () => Promise<string>, skip?: string): Promise<Part> {
  const start = performance.now();
  try {
    const evidence = skip ?? await run();
    return { name, status: skip ? "SKIP" : "PASS", evidence, ms: Math.round(performance.now() - start) };
  } catch (error) {
    return { name, status: "FAIL", evidence: error instanceof Error ? error.message : String(error),
      ms: Math.round(performance.now() - start) };
  }
}

export function summarize(parts: Part[]) {
  return {
    passed: parts.every(part => part.status !== "FAIL"),
    parts,
    text: parts.map(p => `${p.status} ${p.name} (${(p.ms / 1000).toFixed(2)}s) — ${p.evidence}`).join("\n") + "\n",
  };
}
