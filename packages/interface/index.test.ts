import { expect, test } from "bun:test";

test("loads the interface workspace", async () => {
  await expect(import("@singularity/interface")).resolves.toBeDefined();
});
