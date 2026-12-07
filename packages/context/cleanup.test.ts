import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKernel } from "@singularity/kernel";
import { SpaceContext } from "./index";

test("closing a space releases live subscriptions and preserves durable ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "push-"));
  const path = join(dir, "space.db");
  const kernel = openKernel(path, []);
  const context = new SpaceContext(kernel);
  try {
    kernel.space.subscribe("durable", ["intent.set"]);
    const stop = context.subscribe(["intent.set"], () => {});
    kernel.space.close();
    const db = new Database(path, { readonly: true });
    try {
      expect(db.query("SELECT name FROM subscriptions").all()).toEqual([{ name: "durable" }]);
    } finally { db.close(); }
    context.close();
    context.close();
    stop();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
