import { expect, test } from "bun:test";
import { EventCatalog, canonicalJson, validate, type EventDefinition, type Schema } from "./index";

test("canonical JSON sorts keys recursively and preserves array order", () => {
  expect(canonicalJson({ z: [false, { 2: "two", 10: "ten" }], a: null }))
    .toBe('{"a":null,"z":[false,{"10":"ten","2":"two"}]}');
  const cycle: unknown[] = [];
  cycle.push(cycle);
  for (const invalid of [cycle, Infinity, NaN, new Date(0), undefined, Array(1), 1n]) {
    expect(() => canonicalJson(invalid)).toThrow();
  }
});

test("validates nested JSON shapes with required and optional own fields", () => {
  const schema: Schema = { type: "object", optional: ["note"], properties: {
    items: { type: "array", items: { type: "enum", values: [null, "set"] } },
    active: { type: "boolean" }, count: { type: "number" }, note: { type: "string" },
  } };
  const valid = { items: [null, "set"], active: false, count: 0 };
  validate(schema, valid);
  validate(schema, { ...valid, note: "ok" });
  for (const invalid of [[], {}, { ...valid, note: false }, { ...valid, extra: true },
    { ...valid, items: null }, { ...valid, items: ["other"] }, { ...valid, active: 1 },
    { ...valid, count: Infinity }, { ...valid, toString: "unexpected" }]) {
    expect(() => validate(schema, invalid)).toThrow();
  }
});

test("catalog requires consecutive versions and validates every upcaster result", () => {
  const catalog = new EventCatalog();
  const first: EventDefinition = { type: "fact.set", v: 1, schema: { type: "string" },
    producer: "writer", consumers: ["reader"], owner: "kernel" };
  expect(() => catalog.register({ ...first, type: "FactSet" })).toThrow();
  expect(() => catalog.register({ ...first, v: 2 })).toThrow();
  catalog.register(first);
  expect(catalog.entries()[0]).toMatchObject(first);
  expect(() => catalog.register(first)).toThrow();
  expect(() => catalog.register({ ...first, v: 2 })).toThrow();
  catalog.register({ ...first, v: 2, upcast: () => 3 });
  expect(() => catalog.latest(first.type, 1, "ok")).toThrow();
  expect(() => catalog.validate(first.type, 3, "ok")).toThrow();
});
