import type { Report } from "./report";
import { random } from "./random";
import { runPopulation } from "./runner";
import type { World } from "./world";

export const defaultComparisonDays = 7;

export type Configure = (world: World) => World;
type Measurements = Report["measurements"];

export function pairedValues(a: Measurements, b: Measurements) {
  return Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).map(name => {
    const left = a[name], right = b[name];
    return { name, difference: left == null || right == null ? null : right - left };
  });
}

export function summarize(values: number[], name: string) {
  const pairs = values.length;
  if (!pairs) return { pairs, mean: null, interval: null, verdict: "no defined pairs" };
  const rng = random(1, "paired-bootstrap", name);
  const samples = Array.from({ length: 2000 }, () => {
    let sum = 0;
    for (let i = 0; i < pairs; i++) sum += values[Math.floor(rng.draw() * pairs)];
    return sum / pairs;
  }).sort((a, b) => a - b);
  const interval = [samples[49], samples[1949]];
  const verdict = interval[0] <= 0 && interval[1] >= 0 ? "interval includes zero" : "interval excludes zero";
  return { pairs, mean: values.reduce((a, b) => a + b, 0) / pairs, interval, verdict };
}

export async function compare(world: World, a: Configure, b: Configure, seeds: number, days = defaultComparisonDays) {
  if (!Number.isSafeInteger(seeds) || seeds < 1) throw new Error("Expected a positive seed count");
  const differences = new Map<string, number[]>();
  const failures = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const left = (await runPopulation(a(world), days, seed)).report;
    const right = (await runPopulation(b(world), days, seed)).report;
    for (const [arm, report] of [["A", left], ["B", right]] as const) {
      if (!report.passed) failures.push({ arm, seed, checks: report.checks.filter(c => c.findings.length) });
    }
    for (const { name, difference } of pairedValues(left.measurements, right.measurements)) {
      if (!differences.has(name)) differences.set(name, []);
      if (difference !== null) differences.get(name)!.push(difference);
    }
  }
  return { seeds, days, failures, passed: !failures.length,
    measurements: Array.from(differences, ([name, values]) => ({ name, ...summarize(values, name) })) };
}
