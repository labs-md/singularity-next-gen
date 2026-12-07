import { operations, type Caller } from "@singularity/interface";
import { openKernel } from "@singularity/kernel";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clock } from "./clock";
import { random } from "./random";
import { scheduler } from "./schedule";
import { personKey } from "./keys";
import { actor, type Context } from "./actor";
import { trace, type Item } from "./trace";
import { eventIntent, logVerifies } from "./invariants";
import { approvals } from "./approval";
import { port } from "./port";
import type { World } from "./world";
import type { Scenario } from "./scenario";
import type { Report } from "./report";
import { measure } from "./measure";
import { coverage } from "./coverage";

export async function run(world: World, scenario: Scenario, seed = scenario.seed) {
  return execute(world, scenario, seed);
}

export async function runPopulation(world: World, days: number, seed: number) {
  if (!Number.isSafeInteger(days) || days < 1) throw new Error("Expected a positive number of days");
  return execute(world, { name: "population", world: world.name, seed, steps: [] }, seed, days);
}

async function execute(world: World, scenario: Scenario, seed: number, days?: number) {
  if (scenario.world !== world.name) throw new Error("Scenario belongs to another world");
  for (const rate of Object.values(world.faults ?? {})) {
    if (!Number.isFinite(rate) || rate < 0 || rate > 1) throw new Error("Invalid fault rate");
  }
  const time = clock(world.calendar.start);
  const schedule = scheduler(time);
  const ids = random(seed, "event");
  const log = trace(time.now);
  const people = world.actors.flat();
  const owner = world.people.owner;
  if (!people.some(a => a.name === owner)) people.push(actor(owner));
  const observer: Caller = { actor: { id: owner, kind: "person" }, principal: null };
  const contexts = new Map<string, Context>();
  const dir = mkdtempSync(join(tmpdir(), "sim-"));
  try {
    const kernel = openKernel(join(dir, "space.db"), world.userspace,
      { clock: time.now, space: world.name, spaceIdGenerator: () => random(seed, "space", world.name).next().toString(16), idGenerator: () => ids.next().toString(16) });
    try {
      kernel.bootstrap(owner);
      const client = port(operations(kernel), observer, record);
      function record(item: Item) {
        log.record(item);
        if (item.kind !== "event") return;
        for (const a of people) {
          const react = a.on?.[item.event.type];
          if (react) schedule.after(0, a.name, () => react(contexts.get(a.name)!, structuredClone(item.event)));
        }
      }
      for (const a of people) {
        if (contexts.has(a.name)) throw new Error("Duplicate actor " + a.name);
        const caller = { actor: { id: a.name, kind: a.kind ?? "person" }, principal: a.principal ?? null };
        let serial = 0;
        const faults = random(seed, "faults", a.name);
        const ctx: Context = {
          populationRun: days !== undefined,
          fault: name => days !== undefined && faults.draw() < (world.faults?.[name] ?? 0),
          caller, now: time.now, random: random(seed, "actor", a.name),
          key: caller.actor.kind === "person" ? personKey(seed, a.name) : undefined,
          after: (ms, task) => schedule.after(ms, a.name, () => task(ctx)),
          call: (op, input) => client.call(caller, op, input),
          command(op, input, { id, intent, expects = {}, expiresAt } = {}) {
            const commandId = JSON.stringify([a.name, id ?? ++serial]);
            return ctx.call(op, { id: commandId, intent: intent ? { id: intent } : null, expects, input,
              ...(expiresAt === undefined ? {} : { expiresAt }) });
          },
        };
        contexts.set(a.name, ctx);
        if (a.start) ctx.after(0, a.start);
      }
      await client.events();
      // A directed step starts after its predecessor even when both are due at the same time.
      function enqueueStep(index: number) {
        const step = scenario.steps[index];
        if (!step) return;
        const ctx = contexts.get(step.actor);
        if (!ctx) throw new Error("Unknown scenario actor " + step.actor);
        ctx.after(step.after ?? 0, async () => {
          try { await step.run(ctx); }
          catch (error) {
            // A failing step ends the scenario, but the run still produces its trace and report.
            log.record({ kind: "check", name: "scenario-step-" + (index + 1), findings: [String(error instanceof Error ? error.message : error)] });
            stepFailures.push("Step " + (index + 1) + " failed: " + (error instanceof Error ? error.message : String(error)));
            return;
          }
          enqueueStep(index + 1);
        });
      }
      const stepFailures: string[] = [];
      enqueueStep(0);
      await schedule.run(() => client.settled(), days === undefined ? undefined : time.now().getTime() + days * 86_400_000);
      for (const read of world.observations ?? []) {
        if (kernel.commands.has(read.operation)) throw new Error("Expected a final-state query");
        await client.call(observer, read.operation, read.input);
      }
      await client.call(observer, "kernel.verifyLog", {});
      const checks = [];
      const steps = { name: "scenario-steps-complete", inspect: () => stepFailures };
      for (const rule of [steps, eventIntent, approvals(world.borders ?? []), logVerifies, ...world.invariants ?? [], ...scenario.expect ?? []]) {
        const findings = rule.inspect(log.lines);
        checks.push({ name: rule.name, findings });
        log.record({ kind: "check", name: rule.name, findings });
      }
      const jsonl = log.jsonl();
      const report: Report = { world: world.name, scenario: scenario.name, seed, checks,
        coverage: coverage(world.coverage ?? {}, log.lines), measurements: measure(log.lines, owner),
        passed: checks.every(c => !c.findings.length),
        traceHash: new Bun.CryptoHasher("sha256").update(jsonl).digest("hex") };
      return { lines: log.lines, jsonl, report };
    } finally { kernel.space.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
