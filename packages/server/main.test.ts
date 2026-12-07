import { expect, test } from "bun:test";
import { join } from "node:path";

test("serve rejects an empty port before opening the space", () => {
  const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "main.ts"), "serve", "."], {
    env: { ...process.env, SNG_PORT: "" },
  });
  expect(child.exitCode).toBe(1);
  expect(child.stderr.toString()).toContain("SNG_PORT must be an integer");
});
