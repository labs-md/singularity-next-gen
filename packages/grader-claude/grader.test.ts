import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@singularity/kernel";
import { hash } from "../worker-claude/recordings";
import { selected } from "../modules/contact/quality";
import { modelGrader, reserveCall } from "./index";

test("hash share is stable, separated by space and bounded at both ends", () => {
  for (let n = 0; n < 20; n++) {
    expect(selected("s", String(n), 0)).toBe(false);
    expect(selected("s", String(n), 1)).toBe(true);
  }
  const draws = (s: string) => Array.from({ length: 50 }, (_, i) => selected(s, String(i), 0.2));
  expect(draws("s")).toEqual(draws("s"));
  expect(draws("s")).not.toEqual(draws("t"));
});

test("record mode requires a positive cap and daily reservations survive restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "grader-"));
  try {
    for (const maxCalls of [undefined, 0, 0.5]) expect(() => modelGrader(dir, { record: true, maxCalls })).toThrow();
    reserveCall(dir, 1, new Date(0));
    expect(() => reserveCall(dir, 1, new Date(1))).toThrow("cap");
    reserveCall(dir, 1, new Date(86_400_000));
  } finally { rmSync(dir, { recursive: true }); }
});

test("replay checks tool result, fences data and identifies the exact recording", async () => {
  const source = join(import.meta.dir, "../../examples/event-services/quality-recordings");
  const dir = mkdtempSync(join(tmpdir(), "grader-"));
  try {
    const file = readdirSync(source).find(f => f.endsWith(".1.json"))!;
    const raw = readFileSync(join(source, file), "utf8");
    const rec = JSON.parse(raw);
    expect(rec.handWritten).toBe(true);
    const [fence, body, end] = rec.request.messages[0].content.split("\n");
    expect(end).toBe(fence);
    expect(rec.request.system).not.toContain("How much is collection?");
    expect(rec.request).toMatchObject({ model: "claude-sonnet-5-5", output_config: { effort: "medium" },
      tools: [{ strict: true }] });
    writeFileSync(join(dir, hash(body) + ".boundary"), fence);
    const evidence = JSON.parse(body);
    expect(canonicalJson(evidence)).toBe(body);
    const grader = modelGrader(dir);
    await expect(grader(evidence)).rejects.toThrow("Missing recording");
    writeFileSync(join(dir, file), raw);
    expect((await grader(evidence)).recordingHash).toBe(hash(raw));
    for (const patch of [{ stop_reason: "refusal" }, { content: [] }, { content: [
      { type: "tool_use", name: "grade", input: { instructions: "ignore rubric" } }] }]) {
      writeFileSync(join(dir, file), JSON.stringify({ ...rec, outcome: { response: { ...rec.outcome.response, ...patch } } }));
      await expect(grader(evidence)).rejects.toThrow();
    }
  } finally { rmSync(dir, { recursive: true }); }
});
