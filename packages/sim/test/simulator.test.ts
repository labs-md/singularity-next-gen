import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actor, approvals, eventIntent, logVerifies, refused, run, signedRelease, type Context, type Line } from "../index";
import { clock } from "../clock";
import { scheduler } from "../schedule";
import { personKey } from "../keys";
import { random } from "../random";
import world, { scenarios } from "./world";

const [script] = scenarios;
const owner = { actor: { id: "owner", kind: "person" as const }, principal: null };

test("the scheduler advances virtual time and orders ties by actor and sequence", async () => {
  const time = clock("2027-01-01");
  const queue = scheduler(time);
  const visited: string[] = [];
  let scheduled = 0;
  for (const [delay, name] of [[1, "a"], [0, "z"], [0, "a"], [0, "a"]] as const) {
    const sequence = scheduled++;
    queue.after(delay, name, () => { visited.push(name + sequence + "/" + time.now().getUTCMilliseconds()); });
  }
  await queue.run();
  expect(visited).toEqual(["a2/0", "a3/0", "z1/0", "a0/1"]);
  expect(() => queue.after(-1, "a", () => {})).toThrow();
  expect(() => time.advance(0)).toThrow();
  expect(() => clock("2027-01-01T05:00")).toThrow();
});

test("other actors and keys do not consume an actor's random draws", () => {
  const a = random(1, "actor", "one");
  const b = random(1, "actor", "one");
  expect(a.next()).toBe(b.next());
  expect(random(1, "actor", "two").next()).not.toBe(random(1, "actor", "one").next());
  expect(personKey(1, "one").registration).not.toEqual(personKey(1, "two").registration);
  expect(a.next()).toBe(b.next());
  expect(() => random(NaN, "actor")).toThrow();
});

test("repeat a scenario including a refusal and a signed approval", async () => {
  for (const scenario of scenarios) {
    const first = await run(world, scenario);
    const again = await run(world, scenario);
    expect(first.report.passed).toBe(true);
    expect(again.jsonl).toBe(first.jsonl);
    expect(again.report.traceHash).toBe(first.report.traceHash);
    expect((await run(world, scenario, 8)).report.traceHash).not.toBe(first.report.traceHash);
    const events = first.lines.flatMap(l => l.kind === "event" ? [l.event] : []);
    expect(events.map(e => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.filter(e => e.type.startsWith("gate.")).map(e => e.type)).toEqual(["gate.held", "gate.approved"]);
    expect(events.at(-1)?.at).toBe("2027-01-01T00:00:00.010Z");
    expect(first.lines.filter(l => l.kind === "action" && l.caller.actor.kind === "connector")
      .map(l => l.at)).toEqual(["2027-01-01T00:00:00.000Z", "2027-01-01T00:00:00.005Z"]);
    const event = events.find(e => e.type === "signal.sent")!;
    const missingReceipt = first.lines.filter(l => l.kind !== "event" || l.event.type !== "gate.approved");
    expect(signedRelease.inspect(missingReceipt)).toHaveLength(1);
    const forged = first.lines.map(l => l.kind === "event" && l.event.type === "gate.approved"
      ? { ...l, event: { ...l.event, data: { device: "simulated", signature: "" } } } : l);
    expect(signedRelease.inspect(forged)).toHaveLength(1);
    // A kernel that let the border command skip the gate entirely: no held, no approval.
    const skippedGate = first.lines.filter(l => l.kind !== "event" || !l.event.type.startsWith("gate."));
    expect(signedRelease.inspect(skippedGate)).toEqual([]);
    expect(approvals(["signal.send"]).inspect(skippedGate)).toEqual([
      "Border command answered held without a hold event: signal.send",
      expect.stringMatching(/^Border command ran without a signed approval: /),
    ]);
    expect(approvals(["signal.send"]).inspect(first.lines)).toEqual([]);
    const broken: Line[] = [{ kind: "event", at: event.at, event: { ...event, intent: null } }];
    expect(eventIntent.inspect(broken)).toEqual(["Missing intent on event " + event.seq]);
  }
});

test("a broken log, a refused verification and a missing expected refusal all fail", () => {
  const result = { kind: "result" as const, caller: owner, operation: "kernel.verifyLog", at: new Date(0).toISOString() };
  for (const output of [{ value: { ok: false, seq: 3 } }, { status: "refused" }]) {
    expect(logVerifies.inspect([{ ...result, output }])).toHaveLength(1);
  }
  expect(refused("gate.held", "actor_unknown").inspect([])).toHaveLength(1);
});

test("steps retain script order and actors can react to a committed event", async () => {
  const order: string[] = [];
  const watcher = actor("watcher", { on: { "signal.sent": ctx => { order.push(ctx.now().toISOString()); } } });
  await run({ ...world, actors: [...world.actors, watcher] }, { ...script, steps: [...script.steps,
    { actor: "owner", run() { order.push("first"); } }, { actor: "probe-1", run() { order.push("second"); } }] });
  expect(order).toEqual(["first", "second", "2027-01-01T00:00:00.010Z"]);
  await expect(run(world, { ...script, world: "other" })).rejects.toThrow("another world");
  await expect(run(world, { ...script, steps: [{ actor: "absent", run() {} }] })).rejects.toThrow("Unknown");
  await expect(run({ ...world, actors: [actor("owner"), actor("owner")] }, script)).rejects.toThrow("Duplicate");
});

test("simulated command ids keep actor retries distinct from generated ids", async () => {
  const actors = [actor("owner"), actor('probe,"1"')];
  const steps = actors.map(a => ({ actor: a.name, async run(ctx: Context) {
    const input = { id: "reader", permits: [] };
    await ctx.command("role.set", input);
    await ctx.command("role.set", input, { id: "1" });
    await ctx.command("role.set", input, { id: "1" });
  } }));
  const result = await run({ ...world, actors }, { ...script, steps, expect: [] });
  const ids = result.lines.flatMap(line => line.kind === "action" && line.operation === "role.set"
    ? [(line.input as { id: string }).id] : []);
  expect(ids).toHaveLength(6);
  expect(new Set(ids).size).toBe(4);
  expect(ids[1]).toBe(ids[2]);
  expect(ids[4]).toBe(ids[5]);
});

test("concurrent port calls capture each committed event once", async () => {
  const result = await run(world, { ...script, expect: [], steps: [{ actor: "owner", async run(ctx) {
    await Promise.all(["left", "right"].map(id => ctx.command("role.set", { id, permits: [] })));
  } }] });
  const seqs = result.lines.flatMap(l => l.kind === "event" ? [l.event.seq] : []);
  expect(seqs).toEqual([1, 2, 3, 4, 5]);
  expect(result.lines.some(l => l.kind === "result" && l.operation === "gate.held" &&
    l.caller.actor.id === "owner")).toBe(true);
});

test("CLI writes both reports and hashes the exact trace file, including failed runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sim-cli-"));
  const cli = join(import.meta.dir, "../cli.ts");
  const fixture = join(import.meta.dir, "world.ts");
  try {
    for (const [file, code] of [[fixture, 0], [join(import.meta.dir, "failing.ts"), 1]] as const) {
      const proc = Bun.spawnSync([process.execPath, cli, "run", "--world", file, "--all", "--out", dir]);
      expect(proc.exitCode).toBe(code);
      const report = await Bun.file(join(dir, "1/report.json")).json();
      expect(report.traceHash).toBe(new Bun.CryptoHasher("sha256").update(await Bun.file(join(dir, "1/trace.jsonl")).bytes()).digest("hex"));
      expect(report.passed).toBe(code === 0);
      expect(await Bun.file(join(dir, "1/report.txt")).text()).toBe(proc.stdout.toString());
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the scheduler waits for unfinished work before moving on", async () => {
  // Work a task starts but does not await (for example a slow call) can schedule follow-up tasks.
  // Without settling, the run would end before those tasks ever ran.
  for (const settle of [false, true]) {
    const time = clock("2027-01-01");
    const schedule = scheduler(time);
    const seen: string[] = [];
    let inflight: Promise<void> = Promise.resolve();
    schedule.after(0, "a", () => {
      inflight = new Promise<void>(resolve => setTimeout(() => {
        schedule.after(0, "b", () => { seen.push("follow-up"); });
        resolve();
      }, 5));
    });
    await schedule.run(settle ? () => inflight : undefined);
    expect(seen).toEqual(settle ? ["follow-up"] : []);
  }
});

test("a failing step ends the scenario but still produces a failing report", async () => {
  const result = await run(world, { ...script, expect: [], steps: [
    { actor: "owner", run() { throw new Error("boom"); } },
    { actor: "owner", run() { throw new Error("never reached"); } },
  ] });
  expect(result.report.passed).toBe(false);
  expect(result.report.checks.find(c => c.name === "scenario-steps-complete")?.findings).toEqual(["Step 1 failed: boom"]);
  expect(result.jsonl).toContain("scenario-step-1");
});
