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

export function whatif(source: string, world: World, at: string, change: Configure, days: number, seed: number) {
  const cutoff = clock(at).now().toISOString();
  return withCopy(source, async file => {
    const space = openSpace(file);
    let head: number;
    try {
      verify(space);
      head = space.read({ throughTime: new Date(cutoff) }).at(-1)?.seq ?? 0;
      const db = new Database(file);
      try {
        db.transaction(() => {
          db.run("DELETE FROM events WHERE seq > ?", [head]);
          db.run("UPDATE space SET head = ?", [head]);
          db.run("UPDATE subscriptions SET cursor = min(cursor, ?)", [head]);
          db.run("DROP TABLE IF EXISTS projection_snapshots");
        })();
      } finally { db.close(); }
      verify(space);
    } finally { space.close(); }
    const options = { prefix: { file, at: cutoff, head } };
    const baseline = (await runPopulation(world, days, seed, options)).report;
    const changed = (await runPopulation(change(world), days, seed, options)).report;
    return { at: cutoff, head, baseline, changed, differences: pairedValues(baseline.measurements, changed.measurements),
      passed: baseline.passed && changed.passed };
  });
}
