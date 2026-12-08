import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pilot } from "./contact-pilot";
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
  const missing = await pilot([...replay, "--persona", "visitor-2"]).catch(String);
  expect(String(missing)).toContain("Missing fence");
});

for (const reason of ["refusal", "connection"] as const) {
  test("the contact module routes a real worker driver failure: " + reason, async () => {
    const copy = mkdtempSync(join(tmpdir(), "contact-test-"));
    try {
      cpSync(directory, copy, { recursive: true });
      const base = "4e7b9cb74569ba4fbd3bcd5834d180454f9c3d8a367da2104af5e4935c928834";
      const record = await Bun.file(join(copy, base + ".1.json")).json();
      if (reason === "refusal") record.outcome.response.stop_reason = "refusal";
      else record.outcome = { failure: "connection", retryable: true };
      for (let i = 1; i <= (reason === "connection" ? 3 : 1); i++)
        await Bun.write(join(copy, base + "." + i + ".json"), JSON.stringify(record));
      const { baseline } = await pilot(["--directory", copy, "--l2", "--persona", "visitor-81"]);
      expect(baseline[reason === "refusal" ? "declined" : "no_answer"]).toBe(1);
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
  await expect(pilot(["--record"])).rejects.toThrow("--prices");
  const child = Bun.spawn(["bun", join(import.meta.dir, "contact-pilot.ts"), "--record", "--prices", "1,5,0.1,1.25"], {
    env: { ...process.env, ANTHROPIC_API_KEY: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await child.exited).not.toBe(0);
  expect(await new Response(child.stdout).text()).toContain("Estimated 258 model calls");
  expect(await new Response(child.stderr).text()).toContain("Recording requires a key");
});
