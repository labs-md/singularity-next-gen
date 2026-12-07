#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { run, runPopulation } from "./runner";
import { regress, regressionText } from "./regress";
import { reportText } from "./report";
import { validateMeasurements } from "./measure";
import type { Scenario } from "./scenario";
import { validateFaults, type World } from "./world";
import { replay, whatif } from "./fork";
import { compare, defaultComparisonDays, type Configure } from "./compare";

async function config(file: string | undefined): Promise<Configure> {
  if (!file) throw new Error("Expected a configuration file");
  const { default: configure } = await import(pathToFileURL(resolve(file)).href);
  if (typeof configure !== "function") throw new Error("Configuration must export a world transformation");
  return configure;
}

async function main() {
  const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), allowPositionals: true,
    options: { world: { type: "string" }, scenario: { type: "string" }, seed: { type: "string" }, keep: { type: "boolean" },
      seeds: { type: "string" }, days: { type: "string" }, a: { type: "string" }, b: { type: "string" },
      at: { type: "string" }, change: { type: "string" }, space: { type: "string" },
      all: { type: "boolean" }, out: { type: "string" } } });
  const [mode, file] = positionals;
  const allowed: Record<string, string[]> = {
    run: ["scenario", "all", "seed", "space"], regress: ["seeds"], population: ["days", "seed", "space"],
    replay: ["keep"], whatif: ["days", "seed", "at", "change", "keep"], compare: ["a", "b", "seeds", "days"],
  };
  if (!Object.hasOwn(allowed, mode)) throw new Error("Expected a simulator mode");
  if (positionals.length !== (["replay", "whatif"].includes(mode) ? 2 : 1)) throw new Error("Unexpected positional arguments");
  if (Object.keys(values).some(key => !["out", "world", ...allowed[mode]].includes(key))) throw new Error("Unexpected option for " + mode);
  if (!file && !values.world) throw new Error("Expected --world");
  if (mode === "run" && Boolean(values.scenario) === Boolean(values.all)) throw new Error("Use --scenario NAME or --all");

  const seed = values.seed === undefined ? undefined : Number(values.seed);
  if (values.seed !== undefined && (!/^-?\d+$/.test(values.seed) || !Number.isSafeInteger(seed))) {
    throw new Error("Expected an integer seed");
  }
  async function loadWorld(selectedWorld: string) {
    const source = /^[a-z][a-z0-9-]*$/.test(selectedWorld) && !existsSync(selectedWorld)
      ? join(import.meta.dir, "../../examples", selectedWorld, "world.ts") : selectedWorld;
    const loaded = await import(pathToFileURL(resolve(source)).href) as { default: World; scenarios: Scenario[] };
    validateFaults(loaded.default);
    // Check measurement names once, before any run, even for a world not built with world().
    validateMeasurements(loaded.default.measurements);
    return loaded;
  }
  async function forkWorld(name: string) {
    if (values.world) return (await loadWorld(values.world)).default;
    if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error("Specify --world for this space");
    return (await loadWorld(join(import.meta.dir, "../../examples", name, "world.ts"))).default;
  }
  const out = values.out ?? (mode === "run" ? "sim-output" : join("sim-output", mode));
  if (values.space && ["report.json", "report.txt", "trace.jsonl"].some(name =>
    resolve(out, name) === resolve(values.space!))) throw new Error("Space output conflicts with the report or trace");
  if (file) {
    const source = statSync(file);
    for (const name of ["report.json", "report.txt"]) {
      const output = statSync(join(out, name), { throwIfNoEntry: false });
      if (output?.dev === source.dev && output.ino === source.ino) throw new Error("Report would overwrite the source space");
    }
  }
  async function writeReport(dir: string, report: unknown, text: string) {
    await mkdir(dir, { recursive: true });
    await Promise.all([Bun.write(join(dir, "report.json"), JSON.stringify(report, null, 2) + "\n"),
      Bun.write(join(dir, "report.txt"), text)]);
    await new Promise<void>(resolve => process.stdout.write(text, () => resolve()));
  }
  if (mode === "replay") {
    const differences = await replay(file, forkWorld, { keepCopies: values.keep });
    if (values.keep) console.error("Working copies kept under " + tmpdir());
    await writeReport(out, { differences }, differences.length ? differences.join("\n") + "\n" : "All projections match\n");
    return differences.length ? 1 : 0;
  }
  if (mode === "whatif") {
    if (!values.at) throw new Error("Expected --at");
    const report = await whatif(file, forkWorld, values.at, await config(values.change), Number(values.days ?? defaultComparisonDays), seed ?? 1,
      { keepCopies: values.keep });
    if (values.keep) console.error("Working copies kept under " + tmpdir());
    await writeReport(out, report, ["Verified prefix through event " + report.head, "Baseline", reportText(report.baseline),
      "Changed", reportText(report.changed), "Changed minus baseline",
      ...report.differences.map(d => d.name + "  " + (d.difference ?? "n/a"))].join("\n") + "\n");
    return report.passed ? 0 : 1;
  }
  const { default: world, scenarios } = await loadWorld(values.world!);
  if (mode === "compare") {
    const report = await compare(world, await config(values.a), await config(values.b), Number(values.seeds), Number(values.days ?? defaultComparisonDays));
    await writeReport(out, report, ["Paired mean difference (B minus A), 95% bootstrap interval",
      ...report.measurements.map(m => m.name + "  " + (m.mean ?? "n/a") + "  " + JSON.stringify(m.interval) + "  " + m.verdict),
      ...report.failures.map(f => JSON.stringify(f))].join("\n") + "\n");
    return report.passed ? 0 : 1;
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
    const result = await runPopulation(world, Number(values.days), seed ?? 1, { saveTo: values.space });
    await writeRun(out, result);
    return result.report.passed ? 0 : 1;
  }
  if (values.space && values.all) throw new Error("Use --space with one scenario");
  const selected = scenarios.filter(s => values.all || s.name === values.scenario);
  if (!selected.length) throw new Error("No matching scenario");
  let passed = true;
  for (const [i, scenario] of selected.entries()) {
    const result = await run(world, scenario, seed, { saveTo: values.space });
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
