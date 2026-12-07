import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { canonicalJson, EventCatalog, openSpace, StreamConflict, type EventInput } from "./index";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

const input: EventInput = { type: "fact.set", v: 1, stream: "fact:a", data: "one",
  actor: { kind: "code", id: "writer" }, intent: { id: "goal", v: 1 }, principal: "owner", command: "start" };
const definition = { type: input.type, v: 1, schema: { type: "string" } as const,
  producer: "writer", owner: "kernel", consumers: ["reader"] };

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "event-log-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "events.sqlite");
  const catalog = new EventCatalog();
  catalog.register(definition);
  let counter = 0;
  function open() {
    const space = openSpace(path, { space: "sample", catalog, clock: () => new Date(counter * 1000),
      idGenerator: () => "event-" + ++counter });
    cleanup.push(() => space.close());
    return space;
  }
  return { path, catalog, open };
}

test("stores exact chained envelopes and reads inclusive boundaries in sequence order", () => {
  const { open, path } = fixture();
  const log = open();
  // One write carries one time; the next write is later.
  const [a,b] = log.appendBatch([input, { ...input, stream: "fact:b" }]);
  const c = log.append(input);
  expect(b.at).toBe(a.at);
  expect(c.at > b.at).toBe(true);
  const fields = { ...input, seq: 1, streamVersion: 1, space: "sample", spaceId: log.id, prev: "", id: "event-1",
    at: "1970-01-01T00:00:01.000Z" };
  expect(a).toEqual({ ...fields, hash: createHash("sha256").update(canonicalJson(fields)).digest("hex") });
  expect([b.seq, b.streamVersion, b.prev]).toEqual([2, 1, a.hash]);
  expect([c.seq, c.streamVersion, c.prev]).toEqual([3, 2, b.hash]);
  const reopened = open();
  expect(reopened.read({ afterSeq: 1, throughSeq: 2 })).toEqual([b]);
  expect(reopened.read({ throughTime: new Date(b.at) })).toEqual([a,b]);
  expect(reopened.streamVersion(input.stream)).toBe(2);
  expect(reopened.verifyLog()).toEqual({ ok: true });
  const db = new Database(path);
  try { expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" }); }
  finally { db.close(); }
  expect(() => openSpace(path, { space: "different" })).toThrow();
});

test("rejects stale expectations across connections and rolls back failed batches", () => {
  const { open } = fixture();
  const a = open(), b = open();
  const expected = { [input.stream]: b.streamVersion(input.stream) };
  a.append(input, expected);
  expect(() => b.append({ ...input, stream: "fact:b" }, expected)).toThrow(StreamConflict);
  for (const bad of [{ data: 3 }, { type: "unknown.set" }, { intent: { id: "goal", v: 0 } },
    { stream: "" }, { actor: { kind: "unknown", id: "actor" } }]) {
    expect(() => b.appendBatch([input, { ...input, ...bad } as EventInput])).toThrow();
  }
  expect(b.append(input, { [input.stream]: 1 }).seq).toBe(2);
  expect(b.verifyLog()).toEqual({ ok: true });
});

test("two concurrent writers expecting version zero produce one event", async () => {
  const { open, path } = fixture();
  const space = open();
  const program = `
    import { openSpace, EventCatalog, StreamConflict } from "@singularity/kernel";
    const catalog = new EventCatalog();
    catalog.register(${JSON.stringify(definition)});
    const log = openSpace(process.argv[1], { catalog, clock: () => new Date(0), idGenerator: () => "winner" });
    try {
      log.append(${JSON.stringify(input)}, { "fact:a": 0 });
    } catch (error) {
      if (!(error instanceof StreamConflict)) throw error;
      process.exitCode = 2;
    } finally { log.close(); }
  `;
  const start = () => Bun.spawn([process.execPath, "-e", program, path], { cwd: import.meta.dir }).exited;
  expect((await Promise.all([start(), start()])).sort()).toEqual([0, 2]);
  expect(space.read()).toHaveLength(1);
  expect(space.verifyLog()).toEqual({ ok: true });
});

test("duplicate event IDs fail atomically", () => {
  const { path, catalog } = fixture();
  const space = openSpace(path, { catalog, idGenerator: () => "same", clock: () => new Date(0) });
  try {
    expect(() => space.appendBatch([input, input])).toThrow();
    expect(space.read()).toEqual([]);
    expect(space.append(input).seq).toBe(1);
  } finally { space.close(); }
});

test("upcasts through each version for projections and retains the original hash", () => {
  const { open, catalog } = fixture();
  const space = open();
  const stored = space.append(input);
  catalog.register({ ...definition, v: 2, upcast: value => value + "-two" });
  catalog.register({ ...definition, v: 3, upcast: value => value + "-three" });
  expect(space.readLatest()[0]).toMatchObject({ seq: 1, v: 3, data: "one-two-three" });
  expect(space.read()).toEqual([stored]);
  expect(space.verifyLog()).toEqual({ ok: true });
});

for (const [change, seq] of [
  ["UPDATE events SET envelope = json_set(envelope, '$.data', 'edited') WHERE seq >= 2", 2],
  ["UPDATE events SET envelope = json_set(envelope, '$.prev', '') WHERE seq = 3", 3],
  ["DELETE FROM events WHERE seq = 2", 2], ["DELETE FROM events WHERE seq = 3", 3],
] as const) {
  test("reports first damaged sequence after " + change, () => {
    const { open, path } = fixture();
    const space = open();
    space.appendBatch([input, input, input]);
    const external = new Database(path);
    try { external.run(change); } finally { external.close(); }
    expect(open().verifyLog()).toEqual({ ok: false, seq });
  });
}

test("stores events durably in WAL mode with full synchronous writes", () => {
  const space = fixture().open();
  expect(space.storage()).toEqual({ journalMode: "wal", synchronous: "full" });
});

test("keeps event times monotonic when the clock goes backwards", () => {
  const { path, catalog } = fixture();
  const times = [5000, 1000, 3000];
  let tick = 0;
  let id = 0;
  const space = openSpace(path, { space: "sample", catalog, clock: () => new Date(times[tick++]!),
    idGenerator: () => "event-" + ++id });
  cleanup.push(() => space.close());
  for (let i = 0; i < 3; i++) space.append({ ...input, stream: "fact:" + i });
  expect(space.read().map(event => event.at)).toEqual(Array(3).fill(new Date(5000).toISOString()));
  expect(space.read({ throughTime: new Date(3000) })).toEqual([]);
  expect(space.read({ throughTime: new Date(5000) }).map(event => event.seq)).toEqual([1, 2, 3]);
  expect(space.verifyLog()).toEqual({ ok: true });
});

test("reading through a time returns a prefix of the log", () => {
  const space = fixture().open();
  for (let i = 0; i < 5; i++) space.append({ ...input, stream: "fact:" + i });
  const all = space.read();
  for (const event of all) {
    const prefix = space.read({ throughTime: new Date(event.at) });
    expect(prefix).toEqual(all.slice(0, prefix.length));
    expect(prefix.at(-1)?.seq).toBeGreaterThanOrEqual(event.seq);
  }
});

test("concurrent creators each append to one new space", async () => {
  const { path } = fixture();
  const program = `
    import { EventCatalog, openSpace } from "@singularity/kernel";
    const catalog = new EventCatalog();
    catalog.register(${JSON.stringify(definition)});
    console.log("ready");
    await Bun.stdin.text();
    const space = openSpace(process.argv[1], { catalog });
    try { space.append(${JSON.stringify(input)}); } finally { space.close(); }
  `;
  const writers = Array.from({ length: 16 }, () => Bun.spawn([process.execPath, "-e", program, path],
    { cwd: import.meta.dir, stdin: "pipe", stdout: "pipe" }));
  await Promise.all(writers.map(writer => writer.stdout.getReader().read()));
  for (const writer of writers) writer.stdin.end();
  expect(await Promise.all(writers.map(writer => writer.exited))).toEqual(writers.map(() => 0));
  const space = openSpace(path);
  try {
    expect(space.read()).toHaveLength(writers.length);
    expect(space.verifyLog()).toEqual({ ok: true });
  } finally { space.close(); }
});

test("an in-memory space uses a private memory journal", () => {
  const space = openSpace(":memory:");
  try { expect(space.storage().journalMode).toBe("memory"); } finally { space.close(); }
});
