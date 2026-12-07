import { Database } from "bun:sqlite";
import { closeSync, copyFileSync, existsSync, fsyncSync, openSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openSpace } from "@singularity/kernel";

// SQLite releases this lock even if the service is killed. Keep identity and
// coordination outside the file an operator may need to replace.
// Only init creates identity.db. Serving or restoring never creates it, so a missing identity
// cannot be replaced by an empty one, and a later init cannot give the folder a new identity
// by accident.
export function lockSpace(dir: string, exclusive = false, create = false) {
  const path = join(dir, "identity.db");
  if (!create && !existsSync(path)) {
    throw new Error("No identity.db in " + dir + ". Run init for a new space, or copy the trusted offline identity.db into place to restore one.");
  }
  const lock = new Database(path, { create });
  try {
    lock.run("CREATE TABLE IF NOT EXISTS identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL)");
    lock.run(exclusive ? "BEGIN EXCLUSIVE" : "BEGIN IMMEDIATE");
    return lock;
  } catch (error) {
    lock.close();
    throw new Error("Cannot lock the space: another process is using it. Stop the service first.", { cause: error });
  }
}

export function initialize(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = lockSpace(dir, false, true);
  try {
    if (lock.query("SELECT id FROM identity").get()) throw new Error("Space already initialized.");
    const space = openSpace(join(dir, "space.db"));
    try { lock.run("INSERT INTO identity VALUES (1, ?)", [space.id]); }
    finally { space.close(); }
    lock.run("COMMIT");
  } finally { lock.close(); }
}

function idOf(path: string) {
  const db = new Database(path, { readwrite: true, create: false });
  try { return db.query<{ id: string }, []>("SELECT id FROM space_identity WHERE singleton=1").get()?.id; }
  finally { db.close(); }
}

export function expectedId(lock: Database) {
  const row = lock.query<{ id: string }, []>("SELECT id FROM identity WHERE singleton=1").get();
  if (!row) throw new Error("identity.db holds no space identity. Copy the trusted offline identity.db for this space into place, or run init only for a new space.");
  return row.id;
}

export function checkIdentity(path: string, id: string) {
  if (idOf(path) !== id) throw new Error("Foreign space identity.");
}

// Keep management commands from opening the old file during replacement.
export function accessSpace(dir: string) {
  const guard = new Database(join(dir, "identity.db"), { readonly: true });
  try {
    guard.run("BEGIN");
    checkIdentity(join(dir, "space.db"), expectedId(guard));
    return guard;
  } catch (error) { guard.close(); throw error; }
}

async function digest(path: string) {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk);
  return hash.digest("hex");
}

export async function backup(dir: string, destination: string) {
  const guard = accessSpace(dir);
  try { await snapshot(dir, destination); } finally { guard.close(); }
}

async function snapshot(dir: string, destination: string) {
  mkdirSync(destination, { mode: 0o700 });
  const snapshot = join(destination, "space.db");
  try {
    const db = new Database(join(dir, "space.db"), { readonly: true });
    try {
      db.run("PRAGMA busy_timeout=5000");
      db.run("VACUUM INTO ?", [snapshot]);
    } finally { db.close(); }
    writeFileSync(join(destination, "sha256"), await digest(snapshot) + "  space.db\n", { flag: "wx" });
  } catch (error) {
    rmSync(destination, { recursive: true });
    throw error;
  }
}

function syncPath(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export async function restore(dir: string, source: string) {
  if (!existsSync(join(dir, "identity.db"))) {
    throw new Error("Copy the trusted offline identity.db for this space into the data directory before restoring.");
  }
  const lock = lockSpace(dir, true);
  try {
    const id = expectedId(lock);
    const target = join(dir, "space.db");
    const stage = mkdtempSync(join(dir, ".restore-"));
    try {
      const path = join(stage, "space.db");
      copyFileSync(join(source, "space.db"), path);
      if (await digest(path) + "  space.db\n" !== readFileSync(join(source, "sha256"), "utf8")) {
        throw new Error("Backup sha256 mismatch.");
      }
      checkIdentity(path, id);
      const space = openSpace(path);
      try {
        if (!space.verifyLog().ok) throw new Error("Backup hash chain is invalid.");
      } finally { space.close(); }
      if (existsSync(target)) checkIdentity(target, id);
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        if (existsSync(target + suffix)) throw new Error("Space has SQLite sidecar files. Close all writers and checkpoint it first.");
      }
      syncPath(path);
      renameSync(path, target);
      syncPath(dir);
    } finally { rmSync(stage, { recursive: true }); }
  } finally { lock.close(); }
}
