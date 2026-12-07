import { expect, test } from "bun:test";

test("loads the sim workspace", async () => {
  await expect(import("@singularity/sim")).resolves.toBeDefined();
});
