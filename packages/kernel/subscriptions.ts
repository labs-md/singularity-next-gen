import type { Database } from "bun:sqlite";
import type { Event } from "./space";

export function subscriptions<T extends { seq: number }>(db: Database, present: (event: Event) => T, temporary = false) {
  const table = temporary ? "live_subscriptions" : "subscriptions";
  db.run(`CREATE ${temporary ? "TEMP " : ""}TABLE IF NOT EXISTS ${table} (
    name TEXT PRIMARY KEY, filter TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0
  )`);
  return function subscribe(name: string, types: readonly string[], fromNow = false) {
    if (!name.trim() || !types.length) throw new Error("Expected a subscriber and event types");
    const filter = JSON.stringify([...new Set(types)].sort());
    db.run(`INSERT OR IGNORE INTO ${table}(name, filter, cursor)
      SELECT ?, ?, CASE WHEN ? THEN head ELSE 0 END FROM space`, [name, filter, Number(fromNow)]);
    const stored = db.query<{ filter: string }, [string]>(`SELECT filter FROM ${table} WHERE name = ?`).get(name)!;
    if (stored.filter !== filter) throw new Error("Subscriber already uses another filter");

    const pending = db.query<{ envelope: string }, [string, number]>(`
      SELECT envelope FROM events, ${table}
      WHERE name = ? AND seq > max(cursor, ?) AND json_extract(envelope, '$.type') IN (SELECT value FROM json_each(filter))
      ORDER BY seq LIMIT 1`);
    function next(after = 0): T | undefined {
      const row = pending.get(name, after);
      return row ? present(JSON.parse(row.envelope)) : undefined;
    }
    const acknowledge = db.transaction((seq: number) => {
      if (next()?.seq !== seq) throw new Error("Expected the next matching event");
      db.run(`UPDATE ${table} SET cursor = ? WHERE name = ?`, [seq, name]);
    });
    return { next, acknowledge: (seq: number) => acknowledge.immediate(seq),
      remove: () => db.run(`DELETE FROM ${table} WHERE name = ?`, [name]) };
  };
}
