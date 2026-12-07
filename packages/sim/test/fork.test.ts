import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs, { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serialize } from "node:v8";
import { actor, runPopulation } from "../index";
import { compare } from "../compare";
import { cut, replay, whatif } from "../fork";
import { copySpace } from "../snapshot";
import world from "../../../examples/event-services/world";
import faster from "../../../examples/event-services/configs/b";
import fixture from "./world";

test("replay reports all changed, absent and obsolete projections, including committed WAL writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "replay-"));
  try {
    const sourceDir = join(dir, "source");
    mkdirSync(sourceDir);
    const file = join(sourceDir, "space.db");
    await runPopulation(world, 1, 1, { saveTo: file });
    chmodSync(sourceDir, 0o555);
    try {
      expect(await replay(file, world)).toEqual([]);
      const fork = await whatif(file, world, "2027-01-05", faster, 1, 1);
      expect(fork.passed).toBe(true);
      expect(readdirSync(sourceDir)).toEqual(["space.db"]);
    } finally { chmodSync(sourceDir, 0o755); }
    const db = new Database(file);
    try {
      db.run("PRAGMA journal_mode=WAL");
      db.run("UPDATE projection_snapshots SET state=? WHERE name='rental.requests'", [serialize("changed")]);
      db.run("DELETE FROM projection_snapshots WHERE name='rental.movements'");
      db.run("INSERT INTO projection_snapshots VALUES ('old.view', ?)", [serialize(0)]);
      const differences = await replay(file, world);
      expect(differences).toHaveLength(3);
      expect(differences.join("\n")).toContain("rental.requests stored 'changed' rebuilt");
      expect(differences).toContain("rental.movements has no stored projection");
      expect(differences).toContain("old.view has no current projection");
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("what-if verifies the prefix and runs both arms forward without changing the source", async () => {
  const dir = mkdtempSync(join(tmpdir(), "whatif-"));
  try {
    const file = join(dir, "report.json");
    const original = await runPopulation(world, 7, 1, { saveTo: file });
    const bytes = readFileSync(file);
    expect(readdirSync(dir)).toEqual(["report.json"]);
    const conflict = Bun.spawnSync([process.execPath, join(import.meta.dir, "../cli.ts"), "replay", file, "--out", dir]);
    expect(conflict.exitCode).toBe(1);
    expect(conflict.stderr.toString()).toContain("overwrite the source space");
    const cutoff = "2027-01-08T00:00:00.000Z";
    const events = original.lines.filter(l => l.kind === "event");
    const prefix = events.filter(l => l.at <= cutoff);
    const result = await whatif(file, world, cutoff, faster, 7, 2);
    expect(result.passed).toBe(true);
    expect(result.head).toBe(prefix.length);
    expect(result.head).toBeLessThan(events.length);
    expect(result.baseline.measurements.inquiries).toBeGreaterThan(prefix.filter(l => l.event.type === "inquiry.received").length);
    expect(result.changed.measurements.responseMinutes).toBeLessThan(result.baseline.measurements.responseMinutes!);
    const cli = Bun.spawnSync([process.execPath, join(import.meta.dir, "../cli.ts"), "whatif", file,
      "--at", cutoff, "--change", join(import.meta.dir, "../../../examples/event-services/configs/b.ts"),
      "--out", join(dir, "comparison")]);
    expect(cli.exitCode).toBe(0);
    const report = await Bun.file(join(dir, "comparison/report.json")).json();
    expect(report.baseline.measurements.simulatedWeeks).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(["comparison", "report.json"]);
    expect(readFileSync(file)).toEqual(bytes);
    const db = new Database(file);
    try { db.run("UPDATE space SET head=head+1"); } finally { db.close(); }
    await expect(whatif(file, world, cutoff, faster, 1, 1)).rejects.toThrow("Invalid event log");
    await expect(replay(file, world)).rejects.toThrow("Invalid event log");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("a cut keeps only the command receipts whose events remain", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cut-"));
  try {
    const source = join(dir, "source.db"), file = join(dir, "cut.db");
    await runPopulation(world, 7, 1, { saveTo: source });
    copySpace(source, file);
    const receipts = (path: string) => {
      const db = new Database(path, { readonly: true });
      try {
        return db.query<{ id: string; kept: number }, []>(`SELECT id, EXISTS (SELECT 1 FROM events
          WHERE json_extract(envelope, '$.command') = command_receipts.id) AS kept FROM command_receipts`).all();
      } finally { db.close(); }
    };
    const before = receipts(file);
    cut(file, "2027-01-08T00:00:00.000Z");
    const after = receipts(file);
    expect(after.length).toBeGreaterThan(0);
    expect(after.length).toBeLessThan(before.length);
    expect(after.every(r => r.kept === 1)).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("compare pairs seeds, handles missing rates and reports failed runs", async () => {
  const base = { ...fixture, measurements: world.measurements, actors: [] };
  const changed = { ...base, actors: [actor("owner", { async start(ctx) {
    await ctx.command("role.set", { id: "sample", permits: [] });
  } })] };
  const a = () => base, b = () => changed;
  const result = await compare(base, a, b, 3);
  expect(await compare(base, a, b, 3)).toEqual(result);
  expect(result.passed).toBe(true);
  expect(result.measurements.find(m => m.name === "estimatedOwnerMinutes")).toMatchObject({
    pairs: 3, mean: 2, interval: [2, 2], verdict: "interval excludes zero",
  });
  const same = await compare(base, b, b, 3);
  expect(same.measurements.filter(m => m.pairs).every(m => m.mean === 0 && m.verdict === "interval includes zero")).toBe(true);
  expect(same.measurements.find(m => m.name === "conversion")).toMatchObject({ pairs: 0, interval: null });
  const failed = await compare(base, a, () => ({ ...base, invariants: [{ name: "broken", inspect: () => ["failed"] }] }), 1);
  expect(failed.passed).toBe(false);
  expect(failed.failures[0]).toMatchObject({ arm: "B", seed: 1 });
  await expect(compare(base, a, b, 0)).rejects.toThrow("positive seed count");
}, 30_000);

// Count copies on disk, however they were written: run with a private temporary folder and the
// working copies kept, then count every SQLite database left there by inode (a hard link is the same
// copy), whatever its name. The source folder must gain nothing.
function databasesIn(root: string) {
  const sizes = new Map<string, number>();
  for (const name of readdirSync(root, { recursive: true }).map(String)) {
    const path = join(root, name);
    const stat = fs.statSync(path);
    // A database is recognised by its header, whatever its name.
    if (stat.isFile() && readFileSync(path).subarray(0, 16).toString("latin1") === "SQLite format 3\0") {
      sizes.set(stat.dev + ":" + stat.ino, stat.size);
    }
  }
  return [...sizes.values()].sort((a, b) => b - a);
}

async function databasesLeft(source: string, run: (root: string) => Promise<unknown>) {
  const root = mkdtempSync(join(tmpdir(), "copy-count-root-"));
  const beside = readdirSync(dirname(source)).sort();
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = root;
  try { await run(root); }
  finally { if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous; }
  try {
    expect(readdirSync(dirname(source)).sort()).toEqual(beside);
    return databasesIn(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("replay copies one database and what-if copies two compact arms from a single prefix", async () => {
  const dir = mkdtempSync(join(tmpdir(), "copy-count-"));
  try {
    const source = join(dir, "saved.db");
    await runPopulation(fixture, 1, 1, { saveTo: source });
    const db = new Database(source);
    try { db.run("INSERT INTO projection_snapshots VALUES ('discarded', zeroblob(1048576))"); }
    finally { db.close(); }
    const fullSize = fs.statSync(source).size;
    expect(await databasesLeft(source, () => replay(source, fixture, { keepCopies: true }))).toEqual([fullSize]);
    const forked = await databasesLeft(source, () => whatif(source, fixture, "2027-01-01", w => w, 1, 1, { keepCopies: true }));
    expect(forked).toHaveLength(3);
    expect(forked[0]).toBeLessThan(fullSize - 524288); // The fork is compacted once, in place.
    expect(forked[1]).toBe(forked[0]!);
    expect(forked[2]).toBe(forked[0]!);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("working copies are removed unless kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "copy-clean-"));
  try {
    const source = join(dir, "saved.db");
    await runPopulation(fixture, 1, 1, { saveTo: source });
    expect(await databasesLeft(source, () => replay(source, fixture))).toEqual([]);
    expect(await databasesLeft(source, () => whatif(source, fixture, "2027-01-01", w => w, 1, 1))).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a filesystem without hard links can publish a copy once", () => {
  const dir = mkdtempSync(join(tmpdir(), "plain-copy-"));
  try {
    const source = join(dir, "original.db"), destination = join(dir, "saved.db");
    const db = new Database(source, { create: true });
    try { db.run("CREATE TABLE notes (note TEXT)"); } finally { db.close(); }
    const original = readFileSync(source);
    const link = spyOn(fs, "linkSync").mockImplementation(() => {
      expect(readdirSync(dir).some(name => name.startsWith("space-copy-"))).toBe(true);
      throw Object.assign(new Error("Links unsupported"), { code: "EOPNOTSUPP" });
    });
    try {
      copySpace(source, destination);
      expect(link).toHaveBeenCalledTimes(1);
      expect(readFileSync(destination)).toEqual(original);
      fs.writeFileSync(destination, "keep");
      expect(() => copySpace(source, destination)).toThrow();
      expect(readFileSync(destination, "utf8")).toBe("keep");
      expect(readFileSync(source)).toEqual(original);
      expect(readdirSync(dir).sort()).toEqual(["original.db", "saved.db"]);
    } finally { link.mockRestore(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("copying a space preserves reusable pages", () => {
  const dir = mkdtempSync(join(tmpdir(), "copy-"));
  try {
    const source = join(dir, "source.db"), copy = join(dir, "copy.db");
    const db = new Database(source, { create: true });
    try {
      db.run("CREATE TABLE notes (note TEXT)");
      db.run("INSERT INTO notes VALUES (zeroblob(65536))");
      db.run("DELETE FROM notes");
      const free = db.query("PRAGMA freelist_count").get();
      expect(free).not.toEqual({ freelist_count: 0 });
      copySpace(source, copy);
      const snapshot = new Database(copy, { readonly: true });
      try { expect(snapshot.query("PRAGMA freelist_count").get()).toEqual(free); }
      finally { snapshot.close(); }
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the command line makes the same copies, and --keep leaves them in the temporary folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "copy-cli-"));
  const reports = mkdtempSync(join(tmpdir(), "copy-cli-reports-"));
  try {
    const source = join(dir, "saved.db");
    await runPopulation(world, 7, 1, { saveTo: source });
    const cli = join(import.meta.dir, "../cli.ts");
    const change = join(import.meta.dir, "../../../examples/event-services/configs/a.ts");
    const sim = (root: string, args: string[]) => {
      const child = Bun.spawnSync([process.execPath, cli, ...args, "--out", join(reports, args[0]), "--keep"],
        { env: { ...process.env, TMPDIR: root } });
      expect(child.exitCode).toBe(0);
      expect(child.stderr.toString()).toContain("Working copies kept under " + root);
    };
    expect(await databasesLeft(source, async root => sim(root, ["replay", source]))).toHaveLength(1);
    expect(await databasesLeft(source, async root => sim(root, ["whatif", source, "--at", "2027-01-06", "--change", change, "--days", "1"])))
      .toHaveLength(3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(reports, { recursive: true, force: true });
  }
}, 60_000);
