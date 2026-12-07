import { expect, test } from "bun:test";

test("loads the modules workspace", async () => {
  await expect(import("@singularity/modules")).resolves.toBeDefined();
});
