import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  administer, EventCatalog, kernelRecords, openSpace, registerKernelRecords, StreamConflict,
  type AdministrationCommand, type IdentityKind, type Space,
} from "./index";

let directory: string;
let space: Space;
let sequence: number;
function open() {
  const catalog = new EventCatalog();
  registerKernelRecords(catalog);
  return openSpace(join(directory, "space.db"), { catalog, clock: () => new Date(0),
    idGenerator: () => "event-" + ++sequence });
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "records-"));
  sequence = 0;
  space = open();
});
afterEach(() => {
  space.close();
  rmSync(directory, { recursive: true, force: true });
});
const context = { id: "setup", actor: { kind: "kernel", id: "setup" }, principal: null } as const;
type Action<C> = C extends AdministrationCommand ? Pick<C, "type" | "input" | "expects"> : never;
function run(action: Action<AdministrationCommand>) { return administer(space, { ...context, ...action }); }
function register(id: string, kind: IdentityKind) { return run({ type: "identity.register", input: { id, kind } }); }

test("identities are distinct, versioned, and replayable", () => {
  const view = kernelRecords(space);
  for (const kind of ["person", "code", "agent", "connector"] as const) {
    register(kind, kind);
    expect(view.identity(kind)).toEqual({ kind, roles: [], approvalKeys: [], active: true, version: 1 });
    expect(() => register(kind, kind)).toThrow(StreamConflict);
  }
  expect(() => register("invalid", "kernel" as IdentityKind)).toThrow();
  expect(() => register("", "person")).toThrow();
  expect(view.identity("absent")).toBeUndefined();
  expect(() => run({ type: "identity.deactivate", input: { id: "absent" } })).toThrow();
  run({ type: "identity.deactivate", input: { id: "code" } });
  expect(() => run({ type: "identity.deactivate", input: { id: "code" } })).toThrow();
  space.close();
  space = open();
  expect(kernelRecords(space).identity("code")).toMatchObject({ active: false, version: 2 });
  expect(kernelRecords(space, { throughSeq: 4 }).identity("code")?.active).toBe(true);
  expect(space.verifyLog()).toEqual({ ok: true });
});

test("effective role permissions follow assignments and the current role definition", () => {
  const view = kernelRecords(space);
  register("owner", "person");
  const assign = (roles: string[]) => run({ type: "identity.assign", input: { id: "owner", roles } });
  const set = (permits: string[]) => run({ type: "role.set", input: { id: "reader", permits } });
  expect(() => assign(["missing"])).toThrow();
  expect(() => set([" "])).toThrow();
  set(["fact.read", "fact.read"]);
  assign(["reader", "reader"]);
  expect(view.identity("owner")?.roles).toEqual(["reader"]);
  expect(view.role("reader")?.permits).toEqual(["fact.read"]);
  expect(view.personPermits("owner", "fact.read")).toBe(true);
  set(["fact.set"]);
  expect(view.personPermits("owner", "fact.read")).toBe(false);
  expect(view.personPermits("owner", "fact.set")).toBe(true);
  assign([]);
  expect(view.personPermits("owner", "fact.set")).toBe(false);
  assign(["reader"]);
  run({ type: "identity.deactivate", input: { id: "owner" } });
  expect(view.personPermits("owner", "fact.set")).toBe(false);
});

test("a delegation scopes a cap to an agent and one person until revoked", () => {
  const view = kernelRecords(space);
  register("a", "agent");
  register("p", "person");
  run({ type: "role.set", input: { id: "reader", permits: ["fact.read"] } });
  run({ type: "identity.assign", input: { id: "p", roles: ["reader"] } });
  const grant = (agent: string, principal: string) => run({ type: "delegation.grant",
    input: { agent, principal, cap: ["fact.read", "fact.read"] } });
  for (const [agent, principal] of [["p", "p"], ["a", "a"], ["missing", "p"], ["a", "missing"]]) {
    expect(() => grant(agent, principal)).toThrow();
  }
  grant("a", "p");
  expect(view.delegation("a", "p")).toEqual({ agent: "a", principal: "p", cap: ["fact.read"], version: 1 });
  expect(view.delegation("a", "other")).toBeUndefined();
  expect(view.delegationPermits("a", "p", "fact.read")).toBe(true);
  const revoke = () => run({ type: "delegation.revoke", input: { agent: "a", principal: "p" } });
  revoke();
  expect(view.delegation("a", "p")).toBeUndefined();
  expect(() => revoke()).toThrow();
  run({ type: "identity.deactivate", input: { id: "a" } });
  expect(() => grant("a", "p")).toThrow();
});

test("only a person can hold device approval keys", () => {
  const publicKey = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";
  const add = (id: string, device: string, key = publicKey) => run({ type: "identity.registerkey",
    input: { id, device, publicKey: key } });
  for (const kind of ["agent", "code", "connector"] as const) {
    register(kind, kind);
    expect(() => add(kind, "phone")).toThrow();
  }
  register("p", "person");
  expect(() => add("p", "bad", "invalid")).toThrow();
  add("p", "phone");
  expect(() => add("p", "phone")).toThrow();
  add("p", "tablet");
  expect(kernelRecords(space).identity("p")?.approvalKeys).toEqual([
    { device: "phone", publicKey }, { device: "tablet", publicKey },
  ]);
});

test("intent history preserves direction, causal context and retirement", () => {
  const view = kernelRecords(space);
  register("p", "person");
  const input = { id: "i", owner: "p", goal: "Answer", why: "Be available", check: "Count replies",
    whatWouldChange: "New evidence" };
  expect(() => run({ type: "intent.change", input })).toThrow();
  expect(() => run({ type: "intent.set", input: { ...input, owner: "missing" } })).toThrow();
  for (const field of ["why", "check", "goal", "whatWouldChange"]) {
    expect(() => run({ type: "intent.set", input: { ...input, [field]: "" } })).toThrow();
  }
  const set = administer(space, { type: "intent.set", input, actor: { kind: "person", id: "p" },
    principal: "p", id: "create" });
  expect(set).toMatchObject({ type: "intent.set", actor: { kind: "person", id: "p" }, principal: "p",
    intent: null, command: "create", stream: "intent:i", streamVersion: 1 });
  expect(() => run({ type: "intent.set", input, expects: { "intent:i": 1 } })).toThrow(StreamConflict);
  expect(() => run({ type: "intent.change", input, expects: { "identity:p": 0 } })).toThrow(StreamConflict);
  run({ type: "intent.change", input: { ...input, goal: "Reply sooner" } });
  expect(view.intent("i")).toMatchObject({ goal: "Reply sooner", active: true, version: 2 });
  run({ type: "intent.retire", input: { id: "i" } });
  expect(view.intent("i")).toMatchObject({ goal: "Reply sooner", active: false, version: 3 });
  expect(kernelRecords(space, { throughSeq: set.seq }).intent("i")).toMatchObject({ goal: "Answer", version: 1 });
  expect(() => run({ type: "intent.change", input })).toThrow();
  expect(() => run({ type: "intent.retire", input: { id: "i" } })).toThrow();
  expect(() => run({ type: "intent.set", input })).toThrow();
  expect(space.read({ stream: "intent:i" }).map(e => e.type)).toEqual(["intent.set", "intent.changed", "intent.retired"]);
});

test("a delegation can never exceed the principal's roles", () => {
  const view = kernelRecords(space);
  register("a", "agent");
  register("p", "person");
  const grant = (cap: string[]) => run({ type: "delegation.grant", input: { agent: "a", principal: "p", cap } });
  expect(() => grant(["payment.send"])).toThrow("Cap exceeds the principal's roles");
  run({ type: "role.set", input: { id: "reader", permits: ["fact.read"] } });
  run({ type: "identity.assign", input: { id: "p", roles: ["reader"] } });
  expect(() => grant(["fact.read", "payment.send"])).toThrow("Cap exceeds the principal's roles");
  grant(["fact.read"]);
  expect(view.delegationPermits("a", "p", "fact.read")).toBe(true);

  // Losing the role takes the permission away from the agent too.
  run({ type: "identity.assign", input: { id: "p", roles: [] } });
  expect(view.delegationPermits("a", "p", "fact.read")).toBe(false);
  run({ type: "identity.assign", input: { id: "p", roles: ["reader"] } });
  expect(view.delegationPermits("a", "p", "fact.read")).toBe(true);

  // A deactivated principal delegates nothing.
  run({ type: "identity.deactivate", input: { id: "p" } });
  expect(view.delegation("a", "p")).toBeUndefined();
  expect(view.delegationPermits("a", "p", "fact.read")).toBe(false);
});

test("a deactivated agent loses its delegation", () => {
  const view = kernelRecords(space);
  register("a", "agent");
  register("p", "person");
  run({ type: "role.set", input: { id: "reader", permits: ["fact.read"] } });
  run({ type: "identity.assign", input: { id: "p", roles: ["reader"] } });
  run({ type: "delegation.grant", input: { agent: "a", principal: "p", cap: ["fact.read"] } });
  run({ type: "identity.deactivate", input: { id: "a" } });
  expect(view.delegation("a", "p")).toBeUndefined();
  expect(view.delegationPermits("a", "p", "fact.read")).toBe(false);
});
