import { expect, test } from "bun:test";

test("loads the kernel workspace", async () => {
  await expect(import("@singularity/kernel")).resolves.toBeDefined();
});
