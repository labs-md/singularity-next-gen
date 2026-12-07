import { Database } from "bun:sqlite";
import { openKernel, type KernelModule, type Space } from "@singularity/kernel";
import { serialize, deserialize } from "node:v8";
import { isDeepStrictEqual, inspect } from "node:util";

// VACUUM INTO includes committed WAL pages in one consistent snapshot.
export function copySpace(source: string, destination: string) {
  const db = new Database(source, { readonly: true });
  try { db.query("VACUUM INTO ?").run(destination); }
  finally { db.close(); }
}

export function spaceName(file: string) {
  const db = new Database(file, { readonly: true });
  try { return db.query<{ name: string }, []>("SELECT name FROM space").get()!.name; }
  finally { db.close(); }
}

export function verify(space: Space) {
  const result = space.verifyLog();
  if (!result.ok) throw new Error("Invalid event log at sequence " + result.seq);
}

function projections(space: Space, modules: readonly KernelModule[]) {
  const events = space.readLatest();
  const states = new Map<string, unknown>();
  for (const module of modules) {
    for (const [key, reducer] of Object.entries(module.projections ?? {})) {
      const name = module.name + "." + key;
      states.set(name, events.reduce((s, e) => reducer.apply(s, e), reducer.init()));
    }
  }
  return states;
}

function storeProjections(file: string, states: Map<string, unknown>) {
  const db = new Database(file);
  try {
    db.transaction(() => {
      db.run("CREATE TABLE IF NOT EXISTS projection_snapshots (name TEXT PRIMARY KEY, state BLOB NOT NULL)");
      db.run("DELETE FROM projection_snapshots");
      for (const [name, state] of states) db.run("INSERT INTO projection_snapshots VALUES (?, ?)", [name, serialize(state)]);
    })();
  } finally { db.close(); }
}

// Capture with the deployed reducers before comparing against another build.
export function snapshotSpace(source: string, destination: string, modules: readonly KernelModule[]) {
  copySpace(source, destination);
  const { space } = openKernel(destination, modules);
  try {
    verify(space);
    storeProjections(destination, projections(space, modules));
  } finally { space.close(); }
}

export function compareProjections(copy: string, modules: readonly KernelModule[]) {
  const { space } = openKernel(copy, modules);
  try {
    verify(space);
    const current = projections(space, modules);
    const db = new Database(copy, { readonly: true });
    try {
      const stored = new Map<string, unknown>();
      if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projection_snapshots'").get()) {
        for (const row of db.query<{ name: string; state: Uint8Array }, []>("SELECT * FROM projection_snapshots").all()) {
          try { stored.set(row.name, deserialize(row.state)); }
          catch { stored.set(row.name, Symbol("unreadable snapshot")); }
        }
      }
      const differences: string[] = [];
      for (const name of new Set([...current.keys(), ...stored.keys()])) {
        if (!stored.has(name)) differences.push(name + " has no stored projection");
        else if (!current.has(name)) differences.push(name + " has no current projection");
        else if (!isDeepStrictEqual(current.get(name), stored.get(name))) {
          const show = (v: unknown) => inspect(v, { depth: null, maxArrayLength: null, maxStringLength: null });
          differences.push(name + " stored " + show(stored.get(name)) + " rebuilt " + show(current.get(name)));
        }
      }
      return differences;
    } finally { db.close(); }
  } finally { space.close(); }
}
