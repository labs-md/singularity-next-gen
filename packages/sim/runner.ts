import { AsyncLocalStorage } from "node:async_hooks";
import { operations, type Caller } from "@singularity/interface";
import { openKernel } from "@singularity/kernel";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clock } from "./clock";
import { random } from "./random";
import { scheduler } from "./schedule";
import { personKey } from "./keys";
import { actor, type Context } from "./actor";
import { trace, type Item } from "./trace";
import { eventIntent, eventsBelongToCommands, logVerifies, type Check } from "./invariants";
import { approvals } from "./approval";
import { port } from "./port";
import { isFaultName, validateFaults, type World } from "./world";
import type { Scenario, Step } from "./scenario";
import type { Report } from "./report";
import { measure, measurements, validateMeasurements } from "./measure";
import { coverage } from "./coverage";
import { copySpace, snapshotSpace } from "./snapshot";

export async function run(world: World, scenario: Scenario, seed = scenario.seed, options: { saveTo?: string } = {}) {
  return execute(world, scenario, seed, undefined, options);
}

interface PopulationOptions {
  prefix?: { file: string; at: string; head: number };
  saveTo?: string;
  /** Leave the run's working copy on disk for inspection instead of removing it. */
  keepCopies?: boolean;
}

export async function runPopulation(world: World, days: number, seed: number, options: PopulationOptions = {}) {
  if (!Number.isSafeInteger(days) || days < 1) throw new Error("Expected a positive number of days");
  return execute(world, { name: "population", world: world.name, seed, steps: [] }, seed, days, options);
}

async function execute(world: World, scenario: Scenario, seed: number, days?: number, options: PopulationOptions = {}) {
  const { prefix } = options;
  if (scenario.world !== world.name) throw new Error("Scenario belongs to another world");
  validateFaults(world);
  validateMeasurements(world.measurements);
  const time = clock(prefix?.at ?? world.calendar.start);
  const startTime = time.now().getTime();
  const schedule = scheduler(time, world.stepLimits);
  const ids = random(seed, "event");
  const log = trace(time.now);
  const people = world.actors.flat();
  const owner = world.people.owner;
  if (!people.some(a => a.name === owner)) people.push(actor(owner));
  const observer: Caller = { actor: { id: owner, kind: "person" }, principal: null };
  const contexts = new Map<string, Context>();
  if (options.saveTo && lstatSync(options.saveTo, { throwIfNoEntry: false })) {
    throw new Error("Space output already exists");
  }
  const dir = prefix || options.saveTo ? mkdtempSync(join(tmpdir(), "sim-")) : undefined;
  try {
    const file = dir ? join(dir, "space.db") : ":memory:";
    if (prefix) copySpace(prefix.file, file, options.keepCopies);
    const namespace = prefix ? "fork-" + prefix.head + "-" : "";
    // A fork keeps the identity stored in its copy; the generator only names a new space.
    const kernel = openKernel(file, world.userspace, { clock: time.now, space: prefix ? undefined : world.name,
      spaceIdGenerator: () => random(seed, "space", world.name).next().toString(16), idGenerator: () => namespace + ids.next().toString(16) });
    try {
      const api = operations(kernel);
      const names = new Set(api.list().map(op => op.name));
      if (!Array.isArray(world.borders)) throw new Error("World must declare its borders");
      for (const border of world.borders) {
        const name = typeof border === "string" ? border : border?.operation;
        if (!names.has(name) || !kernel.commands.has(name)) throw new Error("Unknown border command " + name);
        if (typeof border !== "string" && typeof border.when !== "function") {
          throw new Error("Border condition for " + name + " must be a function");
        }
      }
      for (const { operation } of world.observations ?? []) {
        if (!names.has(operation) || kernel.commands.has(operation)) throw new Error("Unknown observation query " + operation);
      }
      // No interface operation can create the first authorized caller.
      if (!prefix?.head) kernel.bootstrap(owner);
      let readingHistory = Boolean(prefix?.head);
      const client = port(api, observer, record);
      let inSetup = false;
      let actorsClosed = false;
      const work = new AsyncLocalStorage<{ task: string; actor: string; target?: Step["fault"] }>();
      function record(item: Item) {
        if (readingHistory && item.kind === "event") {
          log.record({ ...item, historical: true });
          return;
        }
        log.record(inSetup && item.kind === "action" ? { ...item, setup: true } : item);
        if (actorsClosed || item.kind !== "event") return;
        for (const a of people) {
          const react = a.on?.[item.event.type];
          if (!react) continue;
          const origin = work.getStore();
          const forced = origin?.target;
          const targeted = forced?.reaction?.actor === a.name && forced.reaction.event === item.event.type;
          const target = targeted ? { name: forced.name } : undefined;
          const task = (targeted && origin ? origin.task + " / " : "") + item.event.type + " " + item.event.id;
          schedule.after(0, a.name, () => work.run({ task, target, actor: a.name }, () => react(contexts.get(a.name)!, structuredClone(item.event))));
        }
      }
      for (const a of people) {
        if (contexts.has(a.name)) throw new Error("Duplicate actor " + a.name);
        const caller = { actor: { id: a.name, kind: a.kind ?? "person" }, principal: a.principal ?? null };
        let serial = 0, taskNumber = 0;
        const faults = random(seed, "faults", a.name);
        const ctx: Context = {
          populationRun: days !== undefined, forkId: namespace,
          fault: name => {
            // An actor naming an unknown fault would otherwise never see it fire.
            if (!isFaultName(name)) throw new Error("Unknown fault " + name);
            const current = work.getStore();
            if (current?.actor !== a.name || actorsClosed) throw new Error("Fault draw outside actor work");
            const fired = days === undefined ? current.target?.name === name && !current.target.reaction :
              faults.draw() < (world.faults?.[name] ?? 0);
            if (fired) log.record({ kind: "fault", name, actor: a.name, task: current.task });
            return fired;
          },
          caller, now: time.now, random: random(seed, "actor", a.name),
          key: caller.actor.kind === "person" ? personKey(seed, a.name, prefix ? "simulated-" + namespace + seed : undefined) : undefined,
          after: (ms, task) => {
            if (actorsClosed) throw new Error("Run closed");
            const label = "task " + ++taskNumber;
            schedule.after(ms, a.name, () => work.run({ task: label, actor: a.name }, () => task(ctx)));
          },
          call: (op, input) => client.call(caller, op, input),
          command(op, input, { id, intent, expects = {}, expiresAt, task } = {}) {
            const commandId = namespace + JSON.stringify([a.name, id === undefined ? ++serial : String(id)]);
            return ctx.call(op, { id: commandId, intent: intent ? { id: intent } : null, expects, input, ...(task ? { task } : {}),
              ...(expiresAt === undefined ? {} : { expiresAt }) });
          },
        };
        contexts.set(a.name, ctx);
        if (!prefix?.head && a.setup) {
          const setup = a.setup;
          ctx.after(0, async ctx => {
            inSetup = true;
            try { await setup(ctx); await client.settled(); }
            finally { inSetup = false; }
          });
        }
        const start = prefix?.head ? a.resume : a.start;
        if (start) ctx.after(0, start);
      }
      await client.events();
      readingHistory = false;
      // A directed step starts after its predecessor even when both are due at the same time.
      function enqueueStep(index: number) {
        const step = scenario.steps[index];
        if (!step) return;
        const ctx = contexts.get(step.actor);
        if (!ctx) throw new Error("Unknown scenario actor " + step.actor);
        ctx.after(step.after ?? 0, async () => {
          try { await work.run({ task: "step " + (index + 1), target: step.fault, actor: step.actor }, () => step.run(ctx)); }
          catch (error) {
            if (actorsClosed) return;
            // A failing step ends the scenario, but the run still produces its trace and report.
            log.record({ kind: "check", name: "scenario-step-" + (index + 1), findings: [String(error instanceof Error ? error.message : error)] });
            stepFailures.push("Step " + (index + 1) + " failed: " + (error instanceof Error ? error.message : String(error)));
            return;
          }
          if (!actorsClosed) {
            completedSteps++;
            enqueueStep(index + 1);
          }
        });
      }
      let completedSteps = 0;
      const stepFailures: string[] = [];
      enqueueStep(0);
      const actorFailures: string[] = [];
      try {
        await schedule.run(() => client.settled(), days === undefined ? undefined : time.now().getTime() + days * 86_400_000);
      } catch (error) {
        actorFailures.push(String(error));
      } finally {
        actorsClosed = true;
        const unfinished = client.close();
        if (unfinished) actorFailures.push(unfinished + " actor call(s) still running");
      }
      if (!stepFailures.length && completedSteps < scenario.steps.length) {
        stepFailures.push("Step " + (completedSteps + 1) + " did not complete");
      }
      for (const read of world.observations ?? []) {
        await client.observe(read.operation, read.input);
      }
      await client.observe("kernel.verifyLog", {});
      const checks = [];
      const steps: Check = { name: "scenario-steps-complete", inspect: () => stepFailures, exercised: () => scenario.steps.length > 0 };
      const actorWork: Check = { name: "actor-work-complete", inspect: () => actorFailures };
      for (const rule of [actorWork, steps, eventIntent, eventsBelongToCommands, approvals(world.borders), logVerifies, ...world.invariants ?? [], ...scenario.expect ?? []]) {
        const findings = rule.inspect(log.lines);
        const vacuous = !findings.length && rule.exercised && !rule.exercised(log.lines);
        const check = { name: rule.name, findings, ...(vacuous ? { vacuous: true } : {}) };
        checks.push(check);
        log.record({ kind: "check", ...check });
      }
      const jsonl = log.jsonl();
      const counts = measure(log.lines, owner, startTime, world.measurements);
      const report: Report = { world: world.name, scenario: scenario.name, seed, checks,
        coverage: coverage(world.coverage ?? {}, log.lines), measurements: measurements([counts], world.measurements),
        passed: checks.every(c => !c.findings.length),
        traceHash: new Bun.CryptoHasher("sha256").update(jsonl).digest("hex") };
      if (options.saveTo) snapshotSpace(file, options.saveTo, world.userspace);
      return { lines: log.lines, jsonl, report, counts };
    } finally { kernel.space.close(); }
  } finally { if (dir && !options.keepCopies) rmSync(dir, { recursive: true, force: true }); }
}
