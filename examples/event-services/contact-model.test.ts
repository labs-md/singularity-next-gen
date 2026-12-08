import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rehearse } from "./rehearsal";
import { personas } from "./personas";
import { pilot, recordingBudget } from "./contact-pilot";
const directory = join(import.meta.dir, "contact-fixtures");
const replay = ["--l2", "--directory", directory];

test("two hand-written L2 conversations replay, including cutoff and cache usage", async () => {
  const { baseline } = await pilot([...replay, "--persona", "visitor-1", "--persona", "visitor-81"]);
  expect(baseline).toMatchObject({
    conversations: 2,
    solved: 1,
    no_answer: 1,
    kept: 0,
    wrong: 0,
    tokensPerConversation: 135,
  });
  expect(baseline.costPerConversation).toBeCloseTo(0.000304, 8);
  const partial = await pilot([...replay, "--persona", "visitor-2", "--persona", "visitor-1"]);
  expect(partial.baseline).toMatchObject({
    customerErrors: 1, workerErrors: 0, not_run: 1, conversations: 1, solvedRate: 1, wrongRate: 0,
  });
  expect(partial.notRun).toEqual([{ persona: "visitor-2", arm: "baseline" }]);
});

for (const reason of ["refusal", "connection"] as const) {
  test("the contact module routes a real worker driver failure: " + reason, async () => {
    const copy = mkdtempSync(join(tmpdir(), "contact-test-"));
    try {
      cpSync(directory, copy, { recursive: true });
      const base = "f4cc2b57e2ad5926f245c99735de9607b1338817f481fef9fd04619821e3bba1";
      const record = await Bun.file(join(copy, base + ".1.json")).json();
      if (reason === "refusal") record.outcome.response.stop_reason = "refusal";
      else record.outcome = { failure: "connection", retryable: true };
      for (let i = 1; i <= (reason === "connection" ? 3 : 1); i++)
        await Bun.write(join(copy, base + "." + i + ".json"), JSON.stringify(record));
      const { baseline } = await pilot(["--directory", copy, "--l2", "--persona", "visitor-81"]);
      expect(baseline.no_answer).toBe(1);
      expect(baseline.workerErrors).toBe(1);
      expect(baseline.kept).toBe(0);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
}
test("compare pairs identical personas across a playbook change", async () => {
  const r = await pilot(["--worker", "scripted", "--compare", "--persona", "visitor-4", "--persona", "visitor-10"]);
  expect(r.baseline.needlessRate).toBe(1);
  expect(r.changed?.solvedRate).toBe(1);
  expect(r.differences?.solvedRate).toMatchObject({ pairs: 2, mean: 1, interval: [1, 1] });
  expect(r.differences?.wrongRate.interval).toEqual([0, 0]);
});
test("recording requires explicit prices and a credential before constructing a client", async () => {
  await expect(pilot(["--record"])).rejects.toThrow("--max-calls");
  await expect(pilot(["--record", "--max-calls", "1"])).rejects.toThrow("--prices");
  const child = Bun.spawn(
    ["bun", join(import.meta.dir, "contact-pilot.ts"), "--record", "--max-calls", "1", "--prices", "1,5,0.1,1.25"],
    {
      env: { ...process.env, ANTHROPIC_API_KEY: "" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(await child.exited).not.toBe(0);
  const output = await new Response(child.stdout).text();
  expect(output).toContain("Estimated 258 model calls");
  expect(output).toContain("Upper bound 10764 calls");
  expect(await new Response(child.stderr).text()).toContain("Recording requires a key");
});
test("one shared cap permits exactly N network attempts", () => {
  const budget = recordingBudget(2);
  budget.beforeLiveCall();
  expect(budget.full).toBe(false);
  budget.beforeLiveCall();
  expect(budget.full).toBe(true);
  expect(() => budget.beforeLiveCall()).toThrow("--max-calls 2");
  expect(budget.blocked).toBe(true);
  for (const n of [0, -1, 1.5, Infinity]) expect(() => recordingBudget(n)).toThrow("--max-calls");
});
test("customer recordings fence only the goal, facts and request schedule as persona data", async () => {
  let customers = 0;
  for await (const file of new Bun.Glob("*.json").scan(directory)) {
    const recording = await Bun.file(join(directory, file)).json();
    expect(recording.handWritten).toBe(true);
    if (typeof recording.request.system !== "string") continue;
    const payload = JSON.parse(recording.request.messages[0].content.split("\n")[1]);
    expect(Object.keys(payload.persona).sort()).toEqual(["asksAt", "facts", "goal"]);
    customers++;
  }
  expect(customers).toBe(2);
});

test("failure after the first request excludes the entire conversation", async () => {
  const p = personas[85];
  const result = await rehearse(p, {
    async customer(_, messages, history) {
      if (history.length) throw new Error("customer unavailable");
      return messages;
    },
  });
  expect(result.counts).toMatchObject({
    not_run: 1, customerErrors: 1, workerErrors: 0, conversations: 0,
    solved: 0, escalated: 0, needless: 0, wrong: 0, kept: 0,
  });
});
