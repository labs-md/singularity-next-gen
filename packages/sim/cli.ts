#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { resolve, join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { run, runPopulation } from "./runner";
import { regress, regressionText } from "./regress";
import { reportText } from "./report";
import type { World } from "./world";
import type { Scenario } from "./scenario";

async function main() {
  const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), allowPositionals: true,
    options: { world: { type: "string" }, scenario: { type: "string" }, seed: { type: "string" },
      seeds: { type: "string" }, days: { type: "string" },
      all: { type: "boolean" }, out: { type: "string" } } });
  const mode = positionals.join(" ");
  if (!values.world || !["run", "regress", "population"].includes(mode)) throw new Error("Expected a mode and --world");
  if (mode === "run" && Boolean(values.scenario) === Boolean(values.all)) throw new Error("Use --scenario NAME or --all");
  if ((mode !== "run" && (values.scenario || values.all)) || (mode !== "population" && values.days !== undefined) ||
      (mode !== "regress" && values.seeds !== undefined) || (mode === "regress" && values.seed !== undefined)) {
    throw new Error("Unexpected option for " + mode);
  }
  const seed = values.seed === undefined ? undefined : Number(values.seed);
  if (values.seed !== undefined && (!/^-?\d+$/.test(values.seed) || !Number.isSafeInteger(seed))) {
    throw new Error("Expected an integer seed");
  }
  const source = /^[a-z][a-z0-9-]*$/.test(values.world) && !existsSync(values.world)
    ? join(import.meta.dir, "../../examples", values.world, "world.ts") : values.world;
  const { default: world, scenarios } = await import(pathToFileURL(resolve(source)).href) as
    { default: World; scenarios: Scenario[] };
  const out = values.out ?? (mode === "run" ? "sim-output" : join("sim-output", mode));
  async function writeReport(dir: string, report: unknown, text: string) {
    await mkdir(dir, { recursive: true });
    await Promise.all([Bun.write(join(dir, "report.json"), JSON.stringify(report, null, 2) + "\n"),
      Bun.write(join(dir, "report.txt"), text)]);
    await new Promise<void>(resolve => process.stdout.write(text, () => resolve()));
  }
  if (mode === "regress") {
    const report = await regress(world, scenarios, Number(values.seeds ?? 10));
    await writeReport(out, report, regressionText(report));
    return report.passed ? 0 : 1;
  }
  async function writeRun(dir: string, result: Awaited<ReturnType<typeof run>>) {
    await writeReport(dir, result.report, reportText(result.report));
    await Bun.write(join(dir, "trace.jsonl"), result.jsonl);
  }
  if (mode === "population") {
    const result = await runPopulation(world, Number(values.days), seed ?? 1);
    await writeRun(out, result);
    return result.report.passed ? 0 : 1;
  }
  const selected = scenarios.filter(s => values.all || s.name === values.scenario);
  if (!selected.length) throw new Error("No matching scenario");
  let passed = true;
  for (const [i, scenario] of selected.entries()) {
    const result = await run(world, scenario, seed);
    const dir = values.all ? join(out, String(i + 1)) : out;
    await writeRun(dir, result);
    passed &&= result.report.passed;
  }
  return passed ? 0 : 1;
}

if (import.meta.main) {
  let code: number;
  try { code = await main(); }
  catch (error) { console.error(error instanceof Error ? error.message : error); code = 1; }
  // Exit once the report is written: an actor that keeps calling after its run closed must not
  // keep the process alive.
  process.exit(code);
}
