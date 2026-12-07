import { expect, test } from "bun:test";
import { actor, approvals, reportText, run, type Context, type Line, type World } from "../index";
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

test("detached call chains finish before the next step and keep their reactions", async () => {
  const seen: string[] = [];
  const result = await run({ ...quiet, actors: [actor("observer", {
    on: { "role.set": (_, e) => { seen.push(e.stream); } },
  })] }, { ...empty, steps: [
    { actor: "owner", run(ctx) {
      void (async () => {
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
