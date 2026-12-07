import { expect, test } from "bun:test";
import { actor, type Context } from "../actor";
import { runWorker } from "../worker";
import { run } from "../runner";
import { scenario } from "../scenario";
import { world } from "../world";

test("a worker without delegated boot access cannot propose or submit a command", async () => {
  let proposals = 0;
  const attempt = async (ctx: Context) => {
    await expect(runWorker(ctx, { seat: "desk", type: "fact.change", caseId: "case", intent: "measure", input: 1 }, () => {
      proposals++;
      return { input: 1, expects: {} };
    })).rejects.toThrow("Missing delegated worker boot card.");
  };
  const fixture = world({ name: "worker", people: { owner: "owner" }, calendar: { start: "2027-01-01" },
    userspace: [], actors: [actor("script", { kind: "agent", principal: "owner" })] });
  const result = await run(fixture, scenario("no-delegation", { world: "worker", seed: 1, steps: [{ actor: "script", run: attempt }] }));
  expect(result.report.passed).toBe(true);
  expect(proposals).toBe(0);
  expect(result.lines.some(l => l.kind === "action" && l.operation === "fact.change")).toBe(false);
});
