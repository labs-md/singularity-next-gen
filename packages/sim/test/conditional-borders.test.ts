import { expect, test } from "bun:test";
import { defineModule, isObject } from "@singularity/kernel";
import { run } from "../index";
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

test("invalid border conditions identify the command and the error", async () => {
  await expect(post("cash", () => { throw new Error("invalid account"); })).rejects.toThrow(/movement\.post.*invalid account/);
  await expect(post("cash", () => "yes" as unknown as boolean)).rejects.toThrow(/movement\.post.*boolean/);
});
