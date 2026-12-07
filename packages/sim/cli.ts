#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { resolve, join } from "node:path";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { run } from "./runner";
import { reportText } from "./report";
import type { World } from "./world";
import type { Scenario } from "./scenario";

async function main() {
  const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), allowPositionals: true,
    options: { world: { type: "string" }, scenario: { type: "string" }, seed: { type: "string" },
      all: { type: "boolean" }, out: { type: "string", default: "sim-output" } } });
  if (positionals.join(" ") !== "run" || !values.world || Boolean(values.scenario) === Boolean(values.all)) {
    throw new Error("Usage: sim run --world FILE (--scenario NAME | --all) [--seed N] [--out DIR]");
  }
  const seed = values.seed === undefined ? undefined : Number(values.seed);
  if (values.seed !== undefined && (!/^-?\d+$/.test(values.seed) || !Number.isSafeInteger(seed))) {
    throw new Error("Expected an integer seed");
  }
  const source = /^[a-z][a-z0-9-]*$/.test(values.world) && !existsSync(values.world)
    ? join(import.meta.dir, "../../examples", values.world, "world.ts") : values.world;
  const { default: world, scenarios } = await import(pathToFileURL(resolve(source)).href) as
    { default: World; scenarios: Scenario[] };
  const selected = scenarios.filter(s => values.all || s.name === values.scenario);
  if (!selected.length) throw new Error("No matching scenario");
  let passed = true;
  for (const [i, scenario] of selected.entries()) {
    const result = await run(world, scenario, seed);
    const dir = values.all ? join(values.out!, String(i + 1)) : values.out!;
    await mkdir(dir, { recursive: true });
    const text = reportText(result.report);
    await Promise.all([
      Bun.write(join(dir, "trace.jsonl"), result.jsonl),
      Bun.write(join(dir, "report.json"), JSON.stringify(result.report, null, 2) + "\n"),
      Bun.write(join(dir, "report.txt"), text),
    ]);
    process.stdout.write(text);
    passed &&= result.report.passed;
  }
  return passed ? 0 : 1;
}

if (import.meta.main) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }
}
