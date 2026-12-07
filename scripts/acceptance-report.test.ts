import { expect, test } from "bun:test";
import { measurePart, summarize } from "./acceptance-report";

test("a failed part fails acceptance", async () => {
  const part = await measurePart("Verify", async () => { throw new Error("check failed"); });
  expect(summarize([part]).passed).toBe(false);
  expect(part.evidence).toBe("check failed");
});

test("a skipped deploy proof keeps its reason", async () => {
  const part = await measurePart("Deploy", async () => { throw new Error("unexpected run"); }, "bash is missing");
  expect(part.status).toBe("SKIP");
  expect(summarize([part]).passed).toBe(true);
  expect(summarize([part]).text).toContain("bash is missing");
});
