import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSpace } from "@singularity/kernel";
import { copySpace, compareProjections, copiedSpaceName, verify } from "./snapshot";
import { runPopulation } from "./runner";
import { clock } from "./clock";
import type { World } from "./world";
import { pairedValues, type Configure } from "./compare";

type WorldSource = World | ((name: string) => Promise<World>);

/** `keepCopies` leaves the working copies on disk (under the system temporary folder) for inspection. */
export interface ForkOptions { keepCopies?: boolean }

async function withCopy<T>(source: string, world: WorldSource, use: (file: string, world: World) => Promise<T> | T, options: ForkOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sim-fork-"));
  try {
    const copy = join(dir, "space.db");
    copySpace(source, copy, options.keepCopies);
    const name = copiedSpaceName(copy);
    return await use(copy, typeof world === "function" ? await world(name) : world);
  } finally { if (!options.keepCopies) rmSync(dir, { recursive: true, force: true }); }
}

export function replay(source: string, world: WorldSource, options: ForkOptions = {}) {
  return withCopy(source, world, (file, world) => compareProjections(file, world.userspace), options);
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
      db.run("VACUUM");
    } finally { db.close(); }
    verify(space);
    return head;
  } finally { space.close(); }
}

export function whatif(source: string, world: WorldSource, at: string, change: Configure, days: number, seed: number, fork: ForkOptions = {}) {
  const cutoff = clock(at).now().toISOString();
  return withCopy(source, world, async (file, world) => {
    const head = cut(file, cutoff);
    const options = { prefix: { file, at: cutoff, head }, keepCopies: fork.keepCopies };
    const baseline = (await runPopulation(world, days, seed, options)).report;
    const changed = (await runPopulation(change(world), days, seed, options)).report;
    return { at: cutoff, head, baseline, changed, differences: pairedValues(baseline.measurements, changed.measurements),
      passed: baseline.passed && changed.passed };
  }, fork);
}
