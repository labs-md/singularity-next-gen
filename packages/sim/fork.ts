import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSpace } from "@singularity/kernel";
import { copySpace, compareProjections, spaceName, verify } from "./snapshot";
import { runPopulation } from "./runner";
import { clock } from "./clock";
import type { World } from "./world";
import { pairedValues, type Configure } from "./compare";

async function withCopy<T>(source: string, use: (file: string) => Promise<T> | T) {
  const dir = mkdtempSync(join(tmpdir(), "sim-fork-"));
  try {
    const copy = join(dir, "space.db");
    copySpace(source, copy);
    spaceName(copy);
    return await use(copy);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function replay(source: string, world: World) {
  return withCopy(source, file => compareProjections(file, world.userspace));
}

/**
 * Cut a copy of a space at a time. A prefix of a valid log is a valid log. Command receipts go
 * with their events: a receipt whose command has no event left is removed, so a forked world
 * that reuses a command id runs it instead of getting an answer from the discarded future.
 */
export function cut(file: string, cutoff: string) {
  const space = openSpace(file);
  try {
    verify(space);
    const head = space.read({ throughTime: new Date(cutoff) }).at(-1)?.seq ?? 0;
    const db = new Database(file);
    try {
      db.transaction(() => {
        db.run("DELETE FROM events WHERE seq > ?", [head]);
        db.run("UPDATE space SET head = ?", [head]);
        db.run("UPDATE subscriptions SET cursor = min(cursor, ?)", [head]);
        db.run(`DELETE FROM command_receipts WHERE id NOT IN (
          SELECT json_extract(envelope, '$.command') FROM events WHERE json_extract(envelope, '$.command') IS NOT NULL)`);
        db.run("DROP TABLE IF EXISTS projection_snapshots");
      })();
    } finally { db.close(); }
    verify(space);
    return head;
  } finally { space.close(); }
}

export function whatif(source: string, world: World, at: string, change: Configure, days: number, seed: number) {
  const cutoff = clock(at).now().toISOString();
  return withCopy(source, async file => {
    const head = cut(file, cutoff);
    const options = { prefix: { file, at: cutoff, head } };
    const baseline = (await runPopulation(world, days, seed, options)).report;
    const changed = (await runPopulation(change(world), days, seed, options)).report;
    return { at: cutoff, head, baseline, changed, differences: pairedValues(baseline.measurements, changed.measurements),
      passed: baseline.passed && changed.passed };
  });
}
