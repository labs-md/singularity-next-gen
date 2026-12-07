import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventCatalog, openSpace } from "./index";

test("filtered subscribers resume independently at their first unacknowledged event", () => {
  const dir = mkdtempSync(join(tmpdir(), "subscription-"));
  const catalog = new EventCatalog();
  for (const type of ["fact.set", "fact.read"]) catalog.register({
    type, v: 1, schema: { type: "string" }, owner: "facts", producer: "facts", consumers: [],
  });
  let id = 0;
  const open = () => openSpace(join(dir, "sample.db"), { catalog, clock: () => new Date(0), idGenerator: () => String(++id) });
  let space = open();
  try {
    for (const type of ["fact.read", "fact.set", "fact.read", "fact.set"]) space.append({
      type, v: 1, stream: "fact:a", actor: { kind: "code", id: "writer" }, principal: null, intent: null, command: null, data: "",
    });
    const first = space.subscribe("first", ["fact.set"]);
    expect(first.next()?.seq).toBe(2);
    expect(() => first.acknowledge(4)).toThrow();
    space.close();
    space = open();
    const resumed = space.subscribe("first", ["fact.set"]);
    expect(resumed.next()?.seq).toBe(2);
    resumed.acknowledge(2);
    space.close();
    space = open();
    const last = space.subscribe("first", ["fact.set"]);
    expect(last.next()?.seq).toBe(4);
    last.acknowledge(4);
    expect(last.next()).toBeUndefined();
    expect(space.subscribe("second", ["fact.set"]).next()?.seq).toBe(2);
    expect(() => space.subscribe("first", ["fact.read"])).toThrow();
  } finally { space.close(); rmSync(dir, { recursive: true, force: true }); }
});
