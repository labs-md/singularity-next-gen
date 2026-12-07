import { isObject } from "@singularity/kernel";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actor, approvals, eventsBelongToCommands, reportText, run, type Context, type Line, type World } from "../index";
import world, { scenarios } from "./world";

const empty = { ...scenarios[0], steps: [], expect: [] };
const quiet = { ...world, actors: [], observations: [] };


test("a border acceptance fails even if the system erases or rewrites event command ids", async () => {
  const { lines } = await run(world, scenarios[0]);
  for (const command of [null, "different"]) {
    const broken: Line[] = lines.filter(l => l.kind !== "event" || !l.event.type.startsWith("gate.")).map(l => {
      if (l.kind === "event") return { ...l, event: { ...l.event, command } };
      if (l.kind === "result" && l.operation === "signal.send") return { ...l, output: { status: "accepted" } };
      return l;
    });
    expect(approvals(world.borders).inspect(broken)).toEqual(["Border command accepted without a hold: signal.send"]);
  }
});

test("a held border command fails even if the system erases or rewrites the ids of what it ran", async () => {
  const { lines } = await run(world, scenarios[0]);
  const held = lines.findIndex(l => l.kind === "result" && l.operation === "signal.send");
  const sent = lines.find(l => l.kind === "event" && l.event.type === "signal.sent");
  if (held < 0 || sent?.kind !== "event") throw new Error("The scenario must hold signal.send and later send it");
  for (const command of [null, "different"]) {
    for (const keepHold of [true, false]) {
      // The system answers "held" but runs the command in the same interaction, under another id.
      const leaked: Line = { ...sent, event: { ...sent.event, command } };
      const broken = lines.filter(l => l !== sent && (keepHold || l.kind !== "event" || l.event.type !== "gate.held"));
      broken.splice(broken.indexOf(lines[held]!) + 1, 0, leaked);
      expect(approvals(world.borders).inspect(broken)).toContain(
        "Held border command changed the space before approval: signal.send at event " + sent.event.seq);
    }
  }
});

test("a runaway actor cannot starve the process after the run closes", async () => {
  let spins = 0;
  let stop = false;
  const result = await run({ ...quiet, stepLimits: { realMs: 50 } }, { ...empty, steps: [{
    actor: "owner", run(ctx) { void (async () => { while (!stop) { spins++; await ctx.call("gate.held", {}); } })(); },
  }] });
  expect(result.report.passed).toBe(false);
  // A timer still fires after the run, so the command line can print its report and exit.
  const before = spins;
  await new Promise(resolve => setTimeout(resolve, 20));
  stop = true;
  expect(spins).toBeGreaterThan(before);
});

test("the command line exits after reporting a runaway actor", () => {
  const out = mkdtempSync(join(tmpdir(), "runaway-"));
  try {
    for (const args of [["run", "--scenario", "runaway"], ["regress", "--seeds", "2"]]) {
      const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "../cli.ts"), ...args,
        "--world", join(import.meta.dir, "runaway.ts"), "--out", join(out, args[0]!)], { timeout: 20_000 });
      expect(child.signalCode).toBeFalsy();
      expect(child.exitCode).toBe(1);
      expect(existsSync(join(out, args[0]!, "report.json"))).toBe(true);
    }
  } finally { rmSync(out, { recursive: true, force: true }); }
}, 45_000);

test("an event the system writes later, under no id or another id, belongs to no command", async () => {
  const { lines } = await run(world, scenarios[0]);
  const sent = lines.find(l => l.kind === "event" && l.event.type === "signal.sent");
  if (sent?.kind !== "event") throw new Error("The scenario must send a signal");
  expect(eventsBelongToCommands.inspect(lines)).toEqual([]);
  for (const command of [null, "different"]) {
    // No approval: the system runs the held command on its own during a later interaction.
    const broken = lines.filter(l => l !== sent && (l.kind !== "event" || l.event.type !== "gate.approved"));
    const later = broken.findLastIndex(l => l.kind === "action" && l.operation === "gate.held");
    broken.splice(later + 1, 0, { ...sent, event: { ...sent.event, command } });
    expect(eventsBelongToCommands.inspect(broken)).toEqual(["Event " + sent.event.seq + " (signal.sent) does not belong to gate.held"]);
  }
});

test("a retried held border command is not a false alarm", async () => {
  const retried = { ...scenarios[0], steps: scenarios[0].steps.map((step, i) => i > 0 ? step : { ...step, async run(ctx: Context) {
    await ctx.command("intent.set", { id: "goal", owner: "owner", goal: "Send a signal",
      why: "Test delivery", check: "Read the log", whatWouldChange: "Delivery fails" });
    await ctx.command("identity.registerkey", ctx.key!.registration);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await ctx.command("signal.send", { text: "Ready", values: {} }, { id: "once", intent: "goal" })).toMatchObject({ status: "held" });
    }
  } }) };
  const result = await run(world, retried);
  expect(result.report.checks.flatMap(c => c.findings)).toEqual([]);
  expect(result.report.passed).toBe(true);
});

test("an approval releases only the held command it names", async () => {
  const { lines } = await run(world, scenarios[0]);
  // The person approved one command, and the system released events of another.
  const broken = lines.map(l => l.kind === "action" && l.operation === "gate.approve" && isObject(l.input) && isObject(l.input.input)
    ? { ...l, input: { ...l.input, input: { ...l.input.input, held: "another" } } } : l);
  expect(eventsBelongToCommands.inspect(broken)).toContainEqual(expect.stringMatching(/\(signal\.sent\) does not belong to gate\.approve$/));
});

test("a border command for a task in shadow mode may be accepted only as a proposal", async () => {
  const { lines } = await run(world, scenarios[0]);
  const at = lines.findIndex(l => l.kind === "action" && l.operation === "signal.send");
  const end = lines.findIndex((l, i) => i > at && l.kind === "action");
  const hold = lines.find((l, i) => i > at && i < end && l.kind === "event" && l.event.type === "gate.held");
  if (hold?.kind !== "event") throw new Error("The scenario must hold signal.send");
  const proposal: Line = { ...hold, event: { ...hold.event, type: "shadow.proposed", stream: "seat:desk" } };
  const shadowed = (extra: Line[]) => lines.slice(0, end).flatMap((l, i): Line[] => {
    if (i === at && l.kind === "action" && isObject(l.input)) return [{ ...l, input: { ...l.input, task: { seat: "desk", type: "signal.send", caseId: "a" } } }];
    if (l.kind === "result" && l.operation === "signal.send") return [{ ...l, output: { status: "accepted" } }];
    return l === hold ? [proposal, ...extra] : [l];
  });
  expect(approvals(world.borders).inspect(shadowed([]))).toEqual([]);
  const ran: Line = { ...hold, event: { ...hold.event, type: "signal.sent", stream: "signal" } };
  expect(approvals(world.borders).inspect(shadowed([ran]))).toContain("Border command accepted without a hold: signal.send");
  // A retry of an approved command that carries a task reference is not a false alarm.
  const { lines: approvedRun } = await run(world, scenarios[0]);
  const send = approvedRun.find(l => l.kind === "action" && l.operation === "signal.send");
  if (send?.kind !== "action" || !isObject(send.input)) throw new Error("The scenario must send a signal");
  const retry: Line[] = [{ ...send, input: { ...send.input, task: { seat: "desk", type: "signal.send", caseId: "a" } } },
    { kind: "result", at: send.at, caller: send.caller, operation: "signal.send", output: { status: "accepted" } }];
  expect(approvals(world.borders).inspect([...approvedRun, ...retry])).toEqual([]);
});

test("a border command answered with anything but held or refused fails", async () => {
  const { lines } = await run(world, scenarios[0]);
  for (const output of [{ status: "done" }, { status: "executed" }, "ok", null]) {
    const broken: Line[] = lines.map(l => l.kind === "result" && l.operation === "signal.send" ? { ...l, output } : l);
    expect(approvals(world.borders).inspect(broken)).toContainEqual(expect.stringMatching(/^Border command \w+ without a hold: signal.send$/));
  }
});

test("an actor naming an unknown fault fails the run instead of never seeing it fire", async () => {
  const result = await run({ ...quiet, actors: [actor("owner", { start(ctx) {
    (ctx.fault as (name: string) => boolean)("lateAproval");
  } })] }, empty);
  expect(result.report.passed).toBe(false);
  expect(result.jsonl).toContain("Unknown fault lateAproval");
});

test("detached call chains finish before the next step and keep their reactions", async () => {
  const seen: string[] = [];
  const result = await run({ ...quiet, actors: [actor("observer", {
    on: { "role.set": (_, e) => { seen.push(e.stream); } },
  })] }, { ...empty, steps: [
    { actor: "owner", run(ctx) {
      void (async () => {
        // Start late, after several promise turns, so only draining the chain can catch it.
        for (let turn = 0; turn < 5; turn++) await Promise.resolve();
        for (const id of ["one", "two", "three"]) {
          await ctx.command("role.set", { id, permits: [] });
        }
      })();
    } },
    { actor: "owner", async run(ctx) { await ctx.call("kernel.catalog", {}); } },
  ] });
  expect(result.report.passed).toBe(true);
  expect(seen.slice(-3)).toEqual(["role:one", "role:two", "role:three"]);
  expect(result.lines.filter(l => l.kind === "action").map(l => l.operation)).toEqual([
    "role.set", "role.set", "role.set", "kernel.catalog", "kernel.verifyLog",
  ]);
});

test("both start and reaction failures appear in the report and trace", async () => {
  function broken() { throw new Error("handler broke"); }
  for (const behavior of [{ start: broken }, { on: { "identity.registered": broken } }]) {
    const result = await run({ ...quiet, actors: [actor("watcher", behavior)] }, empty);
    expect(result.report.passed).toBe(false);
    expect(result.jsonl).toContain("watcher: Error: handler broke");
  }
});

test("unfinished work is reported and retained contexts cannot submit late calls", async () => {
  let context!: Context;
  const result = await run({ ...quiet, stepLimits: { realMs: 30 } }, { ...empty, steps: [{
    actor: "owner", async run(ctx) {
      context = ctx;
      await new Promise<void>(() => {});
    },
  }] });
  expect(result.report.passed).toBe(false);
  expect(result.jsonl).toContain("work still running");
  expect(await context.command("role.set", { id: "late", permits: [] })).toMatchObject({ code: "run_closed" });
  expect(result.lines.some(l => l.kind === "action" && l.operation === "role.set")).toBe(false);
});

test("calls abandoned by a failing actor cannot run after its failure", async () => {
  const result = await run({ ...quiet, actors: [actor("owner", { start(ctx) {
    void ctx.call("gate.held", {});
    throw new Error("abandoned call");
  } })] }, empty);
  expect(result.report.passed).toBe(false);
  expect(result.jsonl).toContain("1 actor call(s) still running");
  expect(result.lines.some(l => l.kind === "action" && l.operation === "gate.held")).toBe(false);
});

test("a step beyond the simulated limit fails before executing", async () => {
  const result = await run({ ...quiet, stepLimits: { simulatedMs: 5 } }, { ...empty, steps: [
    { actor: "owner", after: 6, run() { throw new Error("should never run"); } },
  ] });
  expect(result.report.passed).toBe(false);
  expect(result.jsonl).toContain("simulated step limit");
  expect(result.jsonl).not.toContain("should never run");
});

test("unknown and wrong-kind operations fail before actors start", async () => {
  const actors = [actor("owner", { start() { throw new Error("validation ran too late"); } })];
  for (const borders of [undefined, ["signal.typo"], ["kernel.catalog"]]) {
    await expect(run({ ...quiet, actors, borders } as World, empty)).rejects.toThrow(/border/);
  }
  for (const operation of ["kernel.typo", "role.set"]) {
    await expect(run({ ...quiet, actors, observations: [{ operation, input: {} }] }, empty)).rejects.toThrow(/observation/);
  }
});

test("an idle world labels unexercised checks in the trace and both reports", async () => {
  const result = await run(quiet, empty);
  expect(result.report.passed).toBe(true);
  for (const name of ["events-name-intent", "border-commands-have-signed-approval", "scenario-steps-complete"]) {
    expect(result.report.checks.find(c => c.name === name)?.vacuous).toBe(true);
    expect(result.lines.some(l => l.kind === "check" && l.name === name && l.vacuous)).toBe(true);
    expect(reportText(result.report)).toContain(name + " passed (not exercised)");
  }
});

test("adding an actor that draws repeatedly preserves the owner's full run of draws", async () => {
  const noisy = actor("extra", { start(ctx) { for (let i = 0; i < 100; ++i) ctx.random.next(); } });
  const draw = actor("owner", { async start(ctx) {
    for (let i = 0; i < 3; ++i) await ctx.command("role.set", { id: String(ctx.random.next()), permits: [] });
  } });
  const first = await run({ ...quiet, actors: [draw] }, empty);
  const second = await run({ ...quiet, actors: [noisy, draw] }, empty);
  expect(first.report.passed && second.report.passed).toBe(true);
  expect(first.lines.filter(l => l.kind === "action" && l.operation === "role.set")).toHaveLength(3);
  expect(second.jsonl).toEqual(first.jsonl);
});
