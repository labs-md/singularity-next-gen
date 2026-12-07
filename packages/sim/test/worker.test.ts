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
      return [{ caseId: "case", input: 1, expects: {} }];
    })).rejects.toThrow("Missing delegated worker boot card.");
  };
  const fixture = world({ name: "worker", people: { owner: "owner" }, calendar: { start: "2027-01-01" },
    userspace: [], borders: [], actors: [actor("script", { kind: "agent", principal: "owner" })] });
  const result = await run(fixture, scenario("no-delegation", { world: "worker", seed: 1, steps: [{ actor: "script", run: attempt }] }));
  expect(result.report.passed).toBe(true);
  expect(proposals).toBe(0);
  expect(result.lines.some(l => l.kind === "action" && l.operation === "fact.change")).toBe(false);
});

test("a worker submits its proposals in order with separate case references", async () => {
  const ids: string[] = [];
  const deadline = "2027-01-02T00:00:00.000Z";
  const ctx = { caller: { actor: { id: "script" }, principal: "owner" },
    call: async () => ({ value: { who: "script", principal: "owner", space: "test", entries: [] } }),
    command: async (_type: string, _input: unknown, options: { expiresAt?: string; task: { caseId: string; type: string } }) => {
      expect(_type).toBe("fact.other");
      expect(options.task.type).toBe("fact.change");
      expect(options.expiresAt).toBe(deadline);
      ids.push(options.task.caseId);
      return options.task.caseId;
    } } as unknown as Context;
  const task = { seat: "desk", type: "fact.change", caseId: "batch", intent: "measure", input: 1 };
  expect(await runWorker(ctx, task, () => ["first", "second"].map(caseId => ({ caseId, type: "fact.other", expiresAt: deadline, input: 1, expects: {} }))))
    .toEqual(["first", "second"]);
  expect(ids).toEqual(["first", "second"]);
});
