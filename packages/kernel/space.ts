import { subscriptions } from "./subscriptions";
import { Database, SQLiteError } from "bun:sqlite";
import { basename } from "node:path";
import { EventCatalog } from "./catalog";
import { canonicalJson, validate, type Schema } from "./json";

export type Actor = { kind: "person" | "agent" | "code" | "connector" | "kernel"; id: string };

export interface EventInput {
  type: string;
  v: number;
  stream: string;
  actor: Actor;
  principal: string | null;
  intent: { id: string; v: number } | null;
  command: string | null;
  data: unknown;
}

export interface Event extends EventInput {
  space: string;
  /** Present on events written after space identifiers were introduced. */
  spaceId?: string;
  seq: number;
  id: string;
  at: string;
  streamVersion: number;
  prev: string;
  hash: string;
}

export interface SpaceOptions {
  space?: string;
  /** Reproducible space identity for simulated worlds. */
  spaceIdGenerator?: () => string;
  clock?: () => Date;
  idGenerator?: () => string;
  catalog?: EventCatalog;
}

/** True when another process holds the space's write lock. */
export function isBusy(error: unknown) {
  return error instanceof SQLiteError && (error.errno & 255) === 5;
}

export class StreamConflict extends Error {
  constructor(readonly stream: string, readonly expected: number, readonly actual: number) {
    super("Stream " + stream + " is at version " + actual + ", expected " + expected);
  }
}

const actorSchema: Schema = { type: "object", properties: {
  id: { type: "string" },
  kind: { type: "enum", values: ["person", "agent", "code", "connector", "kernel"] },
} };
const intentSchema: Schema = { type: "object", properties: { id: { type: "string" }, v: { type: "number" } } };

function hash(fields: Omit<Event, "hash">): string {
  return new Bun.CryptoHasher("sha256").update(canonicalJson(fields)).digest("hex");
}

export function openSpace(path: string, options: SpaceOptions = {}) {
  const db = new Database(path, { create: true, strict: true });
  const clock = options.clock ?? (() => new Date());
  const idGenerator = options.idGenerator ?? (() => crypto.randomUUID());
  const catalog = options.catalog ?? new EventCatalog();
  try {
    db.run("PRAGMA busy_timeout = 5000");
    const deadline = performance.now() + 5000;
    while (true) {
      try {
        const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode=WAL").get();
        if (mode?.journal_mode !== (path === ":memory:" ? "memory" : "wal")) throw new Error("Space requires WAL storage");
        break;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") ||
            performance.now() >= deadline) throw error;
        Bun.sleepSync(10);
      }
    }
    db.run("PRAGMA synchronous=FULL");
    db.run(`CREATE TABLE IF NOT EXISTS space (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), name TEXT NOT NULL, head INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY, envelope TEXT NOT NULL,
      id TEXT GENERATED ALWAYS AS (json_extract(envelope, '$.id')) UNIQUE,
      stream TEXT GENERATED ALWAYS AS (json_extract(envelope, '$.stream')),
      version INTEGER GENERATED ALWAYS AS (json_extract(envelope, '$.streamVersion')),
      at TEXT GENERATED ALWAYS AS (json_extract(envelope, '$.at')),
      UNIQUE (stream, version)
    );
    CREATE TABLE IF NOT EXISTS space_identity (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS command_receipts (
      id TEXT PRIMARY KEY, content TEXT NOT NULL, result TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_type ON events(json_extract(envelope, '$.type'));
    CREATE INDEX IF NOT EXISTS events_command ON events(json_extract(envelope, '$.command'));
    CREATE INDEX IF NOT EXISTS events_at ON events(at)`);
    const readName = db.query<{ name: string }, []>("SELECT name FROM space");
    if (!readName.get()) db.run("INSERT OR IGNORE INTO space VALUES (1, ?, 0)", [options.space ?? basename(path)]);
    const { name } = readName.get()!;
    if (options.space !== undefined && options.space !== name) throw new Error("Space name mismatch");
    const readId = db.query<{ id: string }, []>("SELECT id FROM space_identity");
    const spaceId = readId.get()?.id ?? db.transaction(() => {
      const stored = readId.get();
      if (stored) return stored.id;
      const id = options.spaceIdGenerator?.() ?? crypto.randomUUID();
      db.run("INSERT INTO space_identity VALUES (1, ?)", [id]);
      return id;
    }).immediate();
    const version = db.query<{ version: number }, [string]>(
      "SELECT coalesce(max(version), 0) AS version FROM events WHERE stream = ?",
    );
    function streamVersion(stream: string) { return version.get(stream)!.version; }

    // One time per write: the first read inside a transaction pins it, so a decision and every
    // event it appends carry the same time. It is never earlier than the last event.
    let pinned: string | undefined;
    function now(): string {
      if (pinned !== undefined && db.inTransaction) return pinned;
      const time = clock().toISOString();
      const last = db.query<{ at: string }, []>("SELECT at FROM events ORDER BY seq DESC LIMIT 1").get()?.at ?? "";
      const at = time < last ? last : time;
      if (db.inTransaction) pinned = at;
      return at;
    }
    function released<T>(run: () => T): T {
      try { return run(); } finally { if (!db.inTransaction) pinned = undefined; }
    }

    const appendBatch = db.transaction((inputs: readonly EventInput[], expects: Readonly<Record<string, number>>) => {
      for (const [stream, expected] of Object.entries(expects)) {
        const actual = streamVersion(stream);
        if (actual !== expected) throw new StreamConflict(stream, expected, actual);
      }
      const tail = db.query<{ seq: number; hash: string; at: string }, []>(
        "SELECT seq, json_extract(envelope, '$.hash') AS hash, at FROM events ORDER BY seq DESC LIMIT 1",
      ).get();
      let seq = tail?.seq ?? 0;
      let prev = tail?.hash ?? "";
      let last = tail?.at ?? "";
      const head = db.query<{ head: number }, []>("SELECT head FROM space").get()!.head;
      if (head !== seq) throw new Error("Event log head mismatch");
      const events: Event[] = [];
      for (const { type, v, stream, actor, principal, intent, command, data } of inputs) {
        catalog.validate(type, v, data);
        validate(actorSchema, actor, "actor");
        if (intent !== null) {
          validate(intentSchema, intent, "intent");
          if (!Number.isSafeInteger(intent.v) || intent.v < 1) throw new Error("Invalid intent version");
        }
        if (typeof stream !== "string" || !stream) throw new Error("Invalid stream");
        if (principal !== null && typeof principal !== "string") throw new Error("Invalid principal");
        if (command !== null && typeof command !== "string") throw new Error("Invalid command");
        const id = idGenerator();
        if (typeof id !== "string" || !id) throw new Error("Invalid event id");
        // Event times never go backwards, so reading through a time always returns a prefix of the log.
        const time = now();
        const at = time < last ? last : time;
        last = at;
        const fields = { space: name, spaceId, seq: ++seq, id, at, type, v, stream,
          streamVersion: streamVersion(stream) + 1, actor, principal, intent, command, data, prev };
        const event = { ...fields, hash: hash(fields) };
        db.run("INSERT INTO events(seq, envelope) VALUES (?, ?)", [seq, canonicalJson(event)]);
        prev = event.hash;
        events.push(event);
      }
      if (events.length) db.run("UPDATE space SET head = ? WHERE singleton = 1", [seq]);
      return events;
    });

    type Row = { seq: number; envelope: string };
    function read(range: { afterSeq?: number; throughSeq?: number; throughTime?: Date; stream?: string } = {}): Event[] {
      const filter = range.stream === undefined ? "" : " AND stream = ?";
      const rows = db.query<Row, (number | string | null)[]>(
        "SELECT seq, envelope FROM events WHERE seq > ? AND seq <= ? AND (? IS NULL OR at <= ?)" + filter + " ORDER BY seq",
      );
      const at = range.throughTime?.toISOString() ?? null;
      return rows.all(range.afterSeq ?? 0, range.throughSeq ?? Number.MAX_SAFE_INTEGER, at, at,
        ...(range.stream === undefined ? [] : [range.stream]))
        .map(row => JSON.parse(row.envelope));
    }

    function verifyLog(): { ok: true } | { ok: false; seq: number } {
      return db.transaction(() => {
        let seq = 1;
        let prev = "";
        let last = "";
        for (const row of db.query<Row, []>("SELECT seq, envelope FROM events ORDER BY seq").iterate()) {
          try {
            const { hash: stored, ...fields } = JSON.parse(row.envelope);
            if (row.seq !== seq || fields.seq !== seq || fields.space !== name || fields.prev !== prev ||
                (fields.spaceId !== undefined && fields.spaceId !== spaceId) || fields.at < last || hash(fields) !== stored) return { ok: false as const, seq };
            prev = stored;
            last = fields.at;
          } catch { return { ok: false as const, seq }; }
          seq++;
        }
        const head = db.query<{ head: number }, []>("SELECT head FROM space").get()!.head;
        return head === seq - 1 ? { ok: true as const } : { ok: false as const, seq };
      })();
    }

    function storage() {
      const { journal_mode } = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!;
      const { synchronous } = db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()!;
      return { journalMode: journal_mode, synchronous: (["off", "normal", "full", "extra"] as const)[synchronous] };
    }

    const closeListeners = new Set<() => void>();

    function latest({ hash, prev, ...event }: Event) {
      return { ...event, ...catalog.latest(event.type, event.v, event.data) };
    }

    return {
      name, id: spaceId, clock, catalog, inTransaction: () => db.inTransaction, streamVersion, read, verifyLog, storage,
      eventsOfType(type: string): Event[] {
        return db.query<{ envelope: string }, [string]>(
          "SELECT envelope FROM events WHERE json_extract(envelope, '$.type') = ? ORDER BY seq").all(type)
          .map(row => JSON.parse(row.envelope));
      },
      commandReceipt(id: string) {
        return db.query<{ content: string; result: string }, [string]>(
          "SELECT content, result FROM command_receipts WHERE id = ?").get(id);
      },
      /** The time the next event will carry: the clock, never earlier than the last event, and fixed for one write. */
      now() { return new Date(now()); },
      /** The sequence number of the last event, or 0 for an empty log. */
      head() { return db.query<{ head: number }, []>("SELECT head FROM space").get()!.head; },
      // Uses the events_command index: the same expression as the index.
      eventsOfCommand(id: string): Event[] {
        return db.query<{ envelope: string }, [string]>(
          "SELECT envelope FROM events WHERE json_extract(envelope, '$.command') = ? ORDER BY seq").all(id)
          .map(row => JSON.parse(row.envelope));
      },
      hasRecordedCommand(id: string) {
        return !!db.query("SELECT 1 FROM events WHERE json_extract(envelope, '$.command') = ? LIMIT 1").get(id);
      },
      saveCommandReceipt(id: string, content: string, result: string) {
        db.run("INSERT INTO command_receipts VALUES (?, ?, ?)", [id, content, result]);
      },
      // Subscribers, like projections, see every event at its latest version.
      subscribe: subscriptions(db, latest),
      subscribeLive: subscriptions(db, latest, true),
      onClose(listener: () => void) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
      readTransaction<T>(run: () => T): T { return released(() => db.transaction(run).deferred()); },
      /**
       * Run one write once the space is free. `run` executes inside one immediate transaction; while
       * another process holds the write lock the transaction cannot start, no work has run, and the
       * attempt is retried with backoff. A busy error after work started is never retried. The wait
       * ends with the busy error after `timeoutMs`, or with an error when `signal` is aborted.
       */
      async writeWhenFree<T>(run: () => T, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
        const deadline = performance.now() + (options.timeoutMs ?? Number.POSITIVE_INFINITY);
        for (let delay = 10; ; delay = Math.min(delay * 2, 200)) {
          if (options.signal?.aborted) throw new Error("Stopped while waiting for the space");
          let started = false;
          db.run("PRAGMA busy_timeout = 0");
          try {
            return released(() => db.transaction(() => { started = true; return run(); }).immediate());
          } catch (error) {
            if (started || !isBusy(error) || performance.now() >= deadline) throw error;
          } finally { db.run("PRAGMA busy_timeout = 5000"); }
          await new Promise<void>(resolve => {
            const timer = setTimeout(done, delay);
            function done() { clearTimeout(timer); options.signal?.removeEventListener("abort", done); resolve(); }
            options.signal?.addEventListener("abort", done, { once: true });
          });
        }
      },
      // A busy BEGIN has run no application code. Only that failure is safe to retry.
      tryWrite<T>(run: () => T): T | undefined {
        let started = false;
        db.run("PRAGMA busy_timeout = 0");
        try {
          return released(() => db.transaction(() => {
            started = true;
            return run();
          }).immediate());
        } catch (error) {
          if (!started && isBusy(error)) return undefined;
          throw error;
        } finally {
          db.run("PRAGMA busy_timeout = 5000");
        }
      },
      transaction<T>(run: () => T): T { return released(() => db.transaction(run).immediate()); },
      append(input: EventInput, expects: Readonly<Record<string, number>> = {}) {
        return released(() => appendBatch.immediate([input], expects)[0]);
      },
      appendBatch(inputs: readonly EventInput[], expects: Readonly<Record<string, number>> = {}) {
        return released(() => appendBatch.immediate(inputs, expects));
      },
      // Projection events have upcast data. Hashes belong only to stored envelopes.
      readLatest(range?: Parameters<typeof read>[0]) { return read(range).map(latest); },
      close() {
        for (const listener of closeListeners) listener();
        closeListeners.clear();
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export type Space = ReturnType<typeof openSpace>;
