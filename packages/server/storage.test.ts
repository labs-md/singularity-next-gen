import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKernel } from "@singularity/kernel";
import { backup, initialize, lockSpace, restore } from "./storage";

test("restore checks the digest, event chain, and independent identity before replacing a space", async () => {
  const root = mkdtempSync(join(tmpdir(), "space-restore-"));
  const dir = join(root, "data");
  const other = join(root, "other");
  const copy = join(root, "copy");
  const path = join(dir, "space.db");
  try {
    initialize(dir);
    initialize(other);
    const kernel = openKernel(path, []);
    try { kernel.bootstrap("owner"); } finally { kernel.space.close(); }
    await backup(dir, copy);
    await expect(restore(other, copy)).rejects.toThrow("Foreign space identity");
    const lock = lockSpace(dir);
    try { await expect(restore(dir, copy)).rejects.toThrow("Stop the service first"); }
    finally { lock.close(); }
    await restore(dir, copy);
    const original = await Bun.file(path).bytes();
    await Bun.write(join(copy, "sha256"), "incorrect");
    await expect(restore(dir, copy)).rejects.toThrow("sha256 mismatch");
    const snapshot = join(copy, "space.db");
    const db = new Database(snapshot);
    try { db.run("DELETE FROM events WHERE seq=2"); } finally { db.close(); }
    const digest = new Bun.CryptoHasher("sha256").update(await Bun.file(snapshot).bytes()).digest("hex");
    await Bun.write(join(copy, "sha256"), digest + "  space.db\n");
    await expect(restore(dir, copy)).rejects.toThrow("hash chain");
    expect(await Bun.file(path).bytes()).toEqual(original);
    rmSync(join(other, "space.db"));
    await backup(dir, join(root, "valid"));
    await expect(restore(other, join(root, "valid"))).rejects.toThrow("Foreign space identity");
    expect(await Bun.file(join(other, "space.db")).exists()).toBe(false);
    rmSync(join(other, "identity.db"));
    await expect(restore(other, copy)).rejects.toThrow("Copy the trusted offline identity.db");
    expect(await Bun.file(join(other, "identity.db")).exists()).toBe(false);
  } finally { rmSync(root, { recursive: true }); }
});

test("serving or restoring never creates an identity, so a lost one cannot be replaced by accident", async () => {
  const root = mkdtempSync(join(tmpdir(), "space-identity-"));
  try {
    const dir = join(root, "data"), source = join(root, "source"), copy = join(root, "copy");
    mkdirSync(dir);
    // What serve and restore do first: lock the folder. Both refuse, and nothing is left behind.
    expect(() => lockSpace(dir)).toThrow("Run init for a new space, or copy the trusted offline identity.db");
    expect(existsSync(join(dir, "identity.db"))).toBe(false);
    initialize(source);
    await backup(source, copy);
    await expect(restore(dir, copy)).rejects.toThrow("Copy the trusted offline identity.db");
    expect(existsSync(join(dir, "identity.db"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
