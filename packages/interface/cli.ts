#!/usr/bin/env bun
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isObject } from "@singularity/kernel";
import type { Caller, Operations } from "./index";
import { configuredCaller, runtime } from "./runtime";

export async function cli(api: Operations, caller: () => Caller, argv: string[]) {
  if (!argv.length || argv.includes("--help")) {
    console.log("Usage: sng [--json] <operation> '<JSON input>'\n\n" +
      api.list().map(op => op.name + "  " + op.description).join("\n"));
    return 0;
  }
  const json = argv.includes("--json");
  const [name, input = "{}", ...extra] = argv.filter(arg => arg !== "--json");
  if (!name || extra.length) throw new Error("Expected an operation and one JSON object.");
  const result = await api.call(name, JSON.parse(input), caller());
  if (json) console.log(JSON.stringify(result));
  else if (isObject(result) && result.status === "held") console.log("Held for approval.");
  else if (isObject(result) && result.status === "refused") console.log("Refused (" + result.code + "): " + result.message);
  else console.log(JSON.stringify(result, null, 2));
  return result && typeof result === "object" && "status" in result && result.status === "refused" ? 1 : 0;
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const scratch = !argv.length || argv.includes("--help") ? mkdtempSync(join(tmpdir(), "sng-help-")) : undefined;
  try {
    const app = runtime(scratch && join(scratch, "help.db"));
    try { process.exitCode = await cli(app.api, configuredCaller, argv); }
    finally { app.close(); }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Command failed.");
    process.exitCode = 1;
  } finally { if (scratch) rmSync(scratch, { recursive: true }); }
}
