import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FaultName } from "../packages/sim/world";
import type { compare } from "../packages/sim/compare";
import type { whatif } from "../packages/sim/fork";
import type { Part } from "./acceptance-report";

await Promise.all(["json", "txt"].map(ext => rm("acceptance/report." + ext, { force: true })));
const [rental, studio, { run, runPopulation }, { faultNames }, { faultEvidence, monthFailures, measurePart, summarize }] = await Promise.all([
  import("../examples/event-services/world"), import("../examples/personal-training/world"),
  import("../packages/sim/runner"), import("../packages/sim/world"), import("./acceptance-report"),
]);
const worlds = [rental, studio];
const scratch = await mkdtemp(join(tmpdir(), "acceptance-"));
const parts: Part[] = [];
async function command(args: string[], label = args.join(" ")) {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "inherit" });
  const [code, detail] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) {
    throw new Error(label + " exited with " + code + (detail ? "\n" + detail.trim() : ""));
  }
}

async function sim(args: string[]) {
  const label = args.includes("--scenario") ? "scenario " + args[args.indexOf("--scenario") + 1] : "sim " + args[0];
  await command(["bun", "packages/sim/cli.ts", ...args, "--out", scratch], label);
  return Bun.file(join(scratch, "report.json")).json();
}

async function months() {
  const failures: string[] = [];
  for (const world of worlds) {
    const milestones = world.default.milestones;
    if (!milestones || !Object.keys(milestones).length) throw new Error(world.default.name + " declares no milestones");
    for (let seed = 1; seed <= 100; seed++) {
      try {
        const result = await runPopulation(world.default, 30, seed);
        failures.push(...monthFailures(milestones, result));
      } catch (error) {
        failures.push(world.default.name + " seed " + seed + " " + String(error));
      }
    }
  }
  if (failures.length) throw new Error(failures.join("; "));
  return "Both worlds reached every milestone and passed all checks over 30 days for each seed from 1 to 100.";
}

async function faults() {
  const failures: string[] = [];
  const evidence = new Map<FaultName, string>();
  for (const world of worlds) {
    for (const scenario of world.scenarios) {
      const label = world.default.name + "/" + scenario.name;
      try {
        const result = await run(world.default, scenario);
        if (!result.report.passed) failures.push(label + ": " + result.report.checks.flatMap(c => c.findings).join(", "));
        for (const line of faultEvidence(result)) {
          if (!evidence.has(line.name)) evidence.set(line.name, label + "/" + line.actor + "/" + line.task);
        }
      } catch (error) {
        failures.push(label + ": " + String(error));
      }
    }
  }
  const missing = faultNames.filter(name => !evidence.has(name));
  if (missing.length) failures.push("Missing fault firings: " + missing.join(", "));
  if (failures.length) throw new Error(failures.join("\n"));
  return faultNames.map(name => name + "=" + evidence.get(name)).join(", ");
}

async function copies() {
  const space = join(scratch, "week.db"), world = rental.default.name;
  const configs = "examples/event-services/configs/";
  await sim(["population", "--world", world, "--days", "7", "--seed", "1", "--space", space]);
  await sim(["replay", space]);
  const fork: Awaited<ReturnType<typeof whatif>> = await sim(["whatif", space, "--at", "2027-01-08",
    "--change", configs + "b.ts", "--days", "7"]);
  if (!fork.head || !fork.baseline.passed || !fork.changed.passed) throw new Error("Incomplete what-if proof");
  const args = ["compare", "--world", world, "--a", configs + "a.ts", "--b", configs + "b.ts", "--seeds", "5"];
  const first: Awaited<ReturnType<typeof compare>> = await sim(args);
  const second = await sim(args);
  const metric = first.measurements.find(m => m.pairs === 5 && m.interval && m.name === "meanFirstResponseMinutes");
  if (!metric || !Bun.deepEquals(first.measurements, second.measurements)) throw new Error("No reproducible paired response interval");
  return `Replay matched. Both arms passed from event ${fork.head}. Five seed pairs twice: ${metric.name} ${JSON.stringify(metric.interval)}.`;
}

try {
  parts.push(await measurePart("Verify", async () => {
    await command(["bun", "run", "verify"]);
    return "Type checks, tests, fast regressions and public check passed.";
  }));
  parts.push(await measurePart("Simulated months", months));
  parts.push(await measurePart("Scenario fault coverage", faults));
  parts.push(await measurePart("Replay, what-if and compare", copies));
  parts.push(await measurePart("Shadow to live", async () => {
    for (const name of ["shadow-to-live", "shadow-premature-switch"]) {
      await sim(["run", "--world", rental.default.name, "--scenario", name]);
    }
    return "Live work succeeded and premature activation was refused.";
  }));
  parts.push(await measurePart("Context contract", async () => {
    await command(["bun", "test", "./packages/context/tests/contract.test.ts"]);
    return "The host passed the UNVRS contract suite.";
  }));
  const missing = ["bash", "timeout"].filter(name => !Bun.which(name));
  parts.push(await measurePart("Deployment", async () => {
    await command(["bash", "scripts/deploy-check.sh"]);
    return "Authenticated reads, subscription, live backup, restore and log verification passed.";
  }, missing.length ? "Missing required executable: " + missing.join(", ") : undefined));
  const report = summarize(parts);
  await Bun.write("acceptance/report.json", JSON.stringify({ passed: report.passed, parts }, null, 2) + "\n");
  await Bun.write("acceptance/report.txt", report.text);
  process.stdout.write(report.text);
  process.exitCode = report.passed ? 0 : 1;
} finally {
  await rm(scratch, { recursive: true, force: true });
}
