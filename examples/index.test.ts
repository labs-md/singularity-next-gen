import { expect, test } from "bun:test";

test("loads the examples workspace", async () => {
  await expect(import("@singularity/examples")).resolves.toBeDefined();
});
