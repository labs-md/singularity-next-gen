import { expect, test } from "bun:test";
import { defineModule, isObject, type Command } from "@singularity/kernel";
import { approvals, run, type Line } from "../index";
import world, { scenarios } from "./world";

// This ledger posts every movement immediately, including withdrawals.
const ledger = defineModule({
  name: "ledger", projections: {},
  events: { "movement.posted": { v: 1, schema: { type: "json" } } },
  commands: { "movement.post": {
    schema: { type: "json" }, decide: (_, cmd) => ({
      events: [{ type: "movement.posted", v: 1, stream: "ledger", data: cmd.input }],
    }),
  } },
});
const operation = "movement.post";
function post(credit: string, when: (input: unknown) => boolean) {
  return run({ ...world, userspace: [ledger], actors: [], borders: [{ operation, when }] }, {
    ...scenarios[0], expect: [], steps: [{ actor: "owner", async run(ctx) {
      await ctx.command("intent.set", { id: "goal", owner: "owner", goal: "Record movements",
        why: "Track funds", check: "Read the ledger", whatWouldChange: "Missing entry" });
      await ctx.command(operation, { debit: credit === "cash" ? "fees" : "cash", credit }, { intent: "goal" });
    } }],
  });
}

test("only outgoing cash needs approval", async () => {
  const when = (input: unknown) => isObject(input) && input.credit === "cash";
  for (const credit of ["fees", "cash"]) {
    const { lines, report } = await post(credit, when);
    expect(lines.some(l => l.kind === "event" && l.event.type === "movement.posted")).toBe(true);
    const check = report.checks.find(c => c.name === "border-commands-have-signed-approval");
    if (credit === "cash") {
      expect(check?.findings).toEqual(["Border command accepted without a hold: movement.post",
        expect.stringContaining("Border command ran without a signed approval")]);
    } else {
      expect(report.passed).toBe(true);
      expect(check?.vacuous).toBe(true);
    }
  }
});

test("a broken border condition fails the run with a report, and the command is still checked", async () => {
  for (const [when, message] of [[() => { throw new Error("invalid account"); }, /movement\.post threw: .*invalid account/],
    [() => "yes" as unknown as boolean, /movement\.post must return a boolean/]] as const) {
    const { report } = await post("fees", when as (input: unknown) => boolean);
    expect(report.passed).toBe(false);
    const check = report.checks.find(c => c.name === "border-commands-have-signed-approval");
    expect(check?.findings).toContainEqual(expect.stringMatching(message));
    // Treated as a border, the unheld movement is reported as well.
    expect(check?.findings).toContain("Border command accepted without a hold: movement.post");
  }
});

// A ledger that holds outgoing cash for approval, as a real one should.
const gated = defineModule({
  name: "ledger", projections: {},
  events: { "movement.posted": { v: 1, schema: { type: "json" } } },
  commands: { "movement.post": {
    schema: { type: "json" }, border: (_, cmd) => isObject(cmd.input) && cmd.input.credit === "cash",
    decide: (_, cmd) => ({ events: [{ type: "movement.posted", v: 1, stream: "ledger", data: cmd.input }] }),
  } },
});
async function approvedPayout() {
  const when = (input: unknown) => isObject(input) && input.credit === "cash";
  return run({ ...world, userspace: [gated], actors: [], borders: [{ operation, when }] }, {
    ...scenarios[0], expect: [], steps: [{ actor: "owner", async run(ctx) {
      await ctx.command("intent.set", { id: "goal", owner: "owner", goal: "Pay fees",
        why: "Pay what is owed", check: "Read the ledger", whatWouldChange: "Missing entry" });
      await ctx.command("identity.registerkey", ctx.key!.registration);
      await ctx.command(operation, { debit: "fees", credit: "cash", amount: 53 }, { intent: "goal" });
      const held = await ctx.call("gate.held", {});
      if (!isObject(held) || !Array.isArray(held.value)) throw new Error("Expected held commands");
      const [request] = held.value as { command: Command; spaceId: string }[];
      await ctx.command("gate.approve", ctx.key!.proof(request!.spaceId, request!.command), { intent: "goal" });
    } }],
  });
}

test("a conditional border held and then approved passes", async () => {
  const { report, lines } = await approvedPayout();
  expect(lines.filter(l => l.kind === "event" && l.event.type === "movement.posted")).toHaveLength(1);
  expect(report.checks.flatMap(c => c.findings)).toEqual([]);
  expect(report.passed).toBe(true);
});

test("a held command that differs from what was submitted is caught", async () => {
  const { lines } = await approvedPayout();
  const check = approvals([{ operation, when: input => isObject(input) && input.credit === "cash" }]);
  const tampered: Line[] = lines.map(l => {
    if (l.kind !== "event" || l.event.type !== "gate.held" || !isObject(l.event.data) || !isObject(l.event.data.command)) return l;
    const command = l.event.data.command;
    return { ...l, event: { ...l.event, data: { ...l.event.data, command: { ...command, input: { ...command.input as object, amount: 40 } } } } };
  });
  expect(check.inspect(lines)).toEqual([]);
  expect(check.inspect(tampered)).toContainEqual(expect.stringMatching(/^Held command differs from what was submitted: movement\.post/));
});

function rewriteHold(lines: readonly Line[], change: (command: Record<string, unknown>) => Record<string, unknown>) {
  return lines.map(l => {
    if (l.kind !== "event" || l.event.type !== "gate.held" || !isObject(l.event.data) || !isObject(l.event.data.command)) return l;
    return { ...l, event: { ...l.event, data: { ...l.event.data, command: change(l.event.data.command) } } };
  });
}
const check = () => approvals([{ operation, when: input => isObject(input) && input.credit === "cash" }]);

test("a second hold for the same command, written during approval, is caught and never replaces the first", async () => {
  const { lines } = await approvedPayout();
  const hold = lines.findIndex(l => l.kind === "event" && l.event.type === "gate.held");
  const approval = lines.findIndex(l => l.kind === "action" && l.operation === "gate.approve");
  const first = lines[hold]!;
  if (first.kind !== "event" || !isObject(first.event.data) || !isObject(first.event.data.command)) throw new Error("Expected a hold");
  const second: Line = { ...first, event: { ...first.event, seq: 999, data: { ...first.event.data,
    command: { ...first.event.data.command, input: { debit: "fees", credit: "cash", amount: 5 } } } } };
  const broken = [...lines.slice(0, approval + 1), second, ...lines.slice(approval + 1)];
  expect(check().inspect(broken)).toContain("Command held twice: " + first.event.stream + " at event 999");
});

test("every field a person signs is compared, and a record that is not valid JSON does not stop the check", async () => {
  const { lines } = await approvedPayout();
  for (const change of [(c: Record<string, unknown>) => ({ ...c, expiresAt: "2099-01-01T00:00:00.000Z" }),
    (c: Record<string, unknown>) => ({ ...c, intent: { id: "other" } }), (c: Record<string, unknown>) => ({ ...c, expects: { ledger: 3 } }),
    (c: Record<string, unknown>) => ({ ...c, input: { ...c.input as object, amount: Number.NaN } })]) {
    expect(check().inspect(rewriteHold(lines, change))).toContainEqual(expect.stringMatching(/^Held command differs from what was submitted/));
  }
});

test("a hold must sit on its own command's stream", async () => {
  const { lines } = await approvedPayout();
  const moved = lines.map(l => l.kind === "event" && l.event.type === "gate.held" ? { ...l, event: { ...l.event, stream: "gate:another" } } : l);
  expect(check().inspect(moved)).toContainEqual(expect.stringMatching(/^Hold recorded on another command's stream: gate:another/));
});
