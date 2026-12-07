import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as rental from "../examples/event-services/world";
import * as studio from "../examples/personal-training/world";
import { run, runPopulation } from "../packages/sim/runner";
import { faultNames, type FaultName } from "../packages/sim/world";
import type { compare } from "../packages/sim/compare";
import type { whatif } from "../packages/sim/fork";
import { measurePart, summarize, type Part } from "./acceptance-report";

const worlds = [rental, studio];
const scratch = await mkdtemp(join(tmpdir(), "acceptance-"));
const parts: Part[] = [];
async function command(args: string[]) {
  const child = Bun.spawn(args, { stdout: "ignore", stderr: "inherit" });
  const code = await child.exited;
  if (code !== 0) throw new Error(args.slice(0, 3).join(" ") + " exited with " + code);
}

async function sim(args: string[]) {
  await command(["bun", "packages/sim/cli.ts", ...args, "--out", scratch]);
  return Bun.file(join(scratch, "report.json")).json();
}

async function months() {
  const failures: string[] = [];
  for (const world of worlds) {
    for (let seed = 1; seed <= 100; seed++) {
      const { report } = await runPopulation(world.default, 30, seed);
      if (!report.passed) failures.push(world.default.name + " seed " + seed + " " +
        report.checks.filter(c => c.findings.length).map(c => c.name + ": " + c.findings.join(", ")).join(", "));
    }
  }
  if (failures.length) throw new Error(failures.join("; "));
  return "Both worlds passed 30 days for each seed from 1 to 100.";
}

// A hit counts only in the directed scenario for that fault, with all its expectations passing.
const points: Partial<Record<FaultName, string[]>> = {
  doubleBooking: ["slot.conflict"], staffDeclines: ["assignment.declined", "coach.declined"],
  factChanges: ["approval.stale-refused", "client.changed-time"], wrongReference: ["payment.wrong-reference", "payment.unmatched"],
  lateApproval: ["approval.stale-refused"], lateMessage: ["payment.unfunded-booking"],
};

async function faults() {
  const evidence: string[] = [], missing: string[] = [];
  for (const fault of faultNames) {
    let covered = false, found = false;
    for (const world of worlds) {
      const name = world === studio && fault === "lateMessage" ? "latePayment" : fault;
      const scenario = world.scenarios.find(s => s.name === name);
      if (!scenario) continue;
      found = true;
      const { report } = await run(world.default, scenario);
      if (!report.passed) throw new Error(world.default.name + "/" + fault + " failed");
      const hit = report.coverage.find(p => p.hit && (p.name === fault || points[fault]?.includes(p.name)));
      if (hit) {
        evidence.push(fault + "=" + world.default.name + "/" + name + "/" + hit.name);
        covered = true;
        break;
      }
    }
    if (!covered) missing.push(fault + (found ? " (no matching cover point hit)" : " (no scenario)"));
  }
  if (missing.length) throw new Error("Missing: " + missing.join(", ") + ". Hits: " + evidence.join(", "));
  return evidence.join(", ");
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
      await command(["bun", "packages/sim/cli.ts", "run", "--world", rental.default.name,
        "--scenario", name, "--out", scratch]);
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
