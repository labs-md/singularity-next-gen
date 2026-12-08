import { createPublicKey, verify } from "node:crypto";
import { canonicalJson, isObject, type Schema } from "./json";
import type { Command } from "./modules";
import type { Event, Space } from "./space";
import type { CommandResult } from "./intake";
import { kernelRecords } from "./records";
import type { SeatDefinition } from "./seats";

const str = { type: "string" } as const;
const num = { type: "number" } as const;
const path = { type: "array", items: str } as const;
const condition = { type: "object", properties: { path, op: { type: "enum", values: ["eq", "lte", "gte"] }, value: { type: "json" } } } as const;
const grant = { type: "object", properties: { type: str, conditions: { type: "array", items: condition }, count: num,
  sum: { type: "object", properties: { path, max: num } } }, optional: ["sum"] } as const;
const mandate = { type: "object", properties: { id: str, version: num, seat: str, intents: path,
  grants: { type: "array", items: grant }, expiresAt: str } } as const;
const signed = { mandate, device: str, signature: str };
const reference = { id: str, version: num };
export const mandateFields = {
  "mandate.granted": { ...signed, publicKey: str, delegation: num },
  "mandate.revoked": reference,
  "gate.released": { ...reference, command: { type: "json" }, amount: num },
} as const;
export const mandateCommands = new Map<string, Schema>([
  ["mandate.grant", { type: "object", properties: signed }],
  ["mandate.revoke", { type: "object", properties: reference }],
]);
interface Grant { type: string; conditions: { path: string[]; op: string; value: unknown }[]; count: number; sum?: { path: string[]; max: number } }
export interface Mandate { id: string; version: number; seat: string; intents: string[]; grants: Grant[]; expiresAt: string }
interface Signed { mandate: Mandate; device: string; signature: string }
interface Stored extends Signed { publicKey: string; delegation: number }
interface Release { id: string; version: number; command: Command; amount: number }
export function mandateDigest(spaceId: string, signer: string, device: string, mandate: Mandate) {
  return new Bun.CryptoHasher("sha256").update(canonicalJson({ type: "mandate.grant", spaceId, signer, device, mandate })).digest();
}
function field(input: unknown, path: string[]) {
  for (const part of path) {
    if (!isObject(input) || !Object.hasOwn(input, part)) return undefined;
    input = input[part];
  }
  return input;
}
function whole(n: unknown): n is number { return typeof n === "number" && Number.isSafeInteger(n) && n >= 0; }
export function manageMandate(space: Space, command: Command, intentVersion: number): CommandResult {
  const { actor } = command;
  const denied = (message: string): CommandResult => ({ status: "refused", code: "outside_role", message });
  const invalid = (message: string): CommandResult => ({ status: "refused", code: "invalid_input", message });
  if (actor.kind !== "person") return denied("Only a person can manage mandates.");
  const view = kernelRecords(space);
  const proof = command.input as Signed;
  const revoke = command.type === "mandate.revoke";
  const { id, version } = revoke ? command.input as Mandate : proof.mandate;
  const stream = "mandate:" + id;
  const history = space.read({ stream });
  const last = history.findLast(e => e.type === "mandate.granted");
  const previous = (last?.data as Stored | undefined)?.mandate.version ?? 0;
  // Revoking only removes authority, so any person permitted to revoke may do it. Replacing a
  // mandate stays with its signer.
  if (!revoke && last && last.actor.id !== actor.id) return denied("Only the signer can change this mandate.");
  if (version !== previous + (revoke ? 0 : 1)) return { status: "refused", code: "stale", message: "Unexpected mandate version." };
  function record(type: string, data: unknown): CommandResult {
    return { status: "accepted", events: [space.append({ stream, type, data, v: 1, actor, principal: command.principal,
      command: command.id, intent: { id: command.intent!.id, v: intentVersion } }, {})] };
  }
  if (revoke) return history.at(-1)?.type === "mandate.granted" ? record("mandate.revoked", { id, version }) : invalid("Expected an open mandate.");
  const m = proof.mandate;
  const seat = space.read({ stream: "seat:" + m.seat })[0]?.data as SeatDefinition | undefined;
  const end = new Date(m.expiresAt);
  if (!id.trim() || !seat || !Number.isFinite(end.getTime()) || end.toISOString() !== m.expiresAt || end <= space.now() ||
      !m.intents.length || !m.intents.every(i => seat.intents.includes(i) && view.intent(i)?.active) ||
      !m.grants.length || new Set(m.grants.map(g => g.type)).size !== m.grants.length) return invalid("Invalid mandate scope or expiry.");
  const delegation = view.delegation(seat.holder, actor.id);
  if (!delegation || !view.personPermits(actor.id, "gate.approve")) return denied("Expected personal approval authority and a delegated seat.");
  for (const g of m.grants) {
    if (!seat.tasks.some(t => t.type === g.type || t.alternatives?.includes(g.type)) || !whole(g.count) || (g.sum && !whole(g.sum.max)) ||
        g.conditions.some(c => c.op !== "eq" && typeof c.value !== "number")) return invalid("Invalid grant or limit.");
    if (!view.delegationPermits(seat.holder, actor.id, g.type)) return denied("Grant exceeds current authority.");
  }
  const key = view.identity(actor.id)?.approvalKeys.find(k => k.device === proof.device);
  const sig = Buffer.from(proof.signature, "base64");
  if (!key || sig.length !== 64 || sig.toString("base64") !== proof.signature || !verify(null, mandateDigest(space.id, actor.id, proof.device, m),
    createPublicKey({ type: "spki", format: "der", key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(key.publicKey, "base64")]) }), sig))
    return { status: "refused", code: "approval_invalid", message: "Expected the signer's device signature." };
  return record("mandate.granted", { ...proof, publicKey: key.publicKey, delegation: delegation.version });
}
// A day's limits are shared by every version of a mandate: signing a new version the same day
// never adds to what was already used.
function usage(space: Space, m: Mandate, type: string, day: string) {
  let count = 0, sum = 0;
  for (const e of space.eventsOfType("gate.released")) {
    const r = e.data as Release;
    if (r.id === m.id && r.command.type === type && e.at.startsWith(day)) {
      count++; sum += r.amount;
    }
  }
  return { count, sum };
}
export function mandateUsage(space: Space) {
  const day = space.now().toISOString().slice(0, 10);
  const current = new Map(space.eventsOfType("mandate.granted").map(e => [(e.data as Stored).mandate.id, e]));
  return [...current.values()].flatMap(e => {
    const { mandate: m } = e.data as Stored;
    const revoked = space.read({ stream: e.stream }).at(-1)?.type === "mandate.revoked";
    return m.grants.map(g => ({ id: m.id, version: m.version, revoked, type: g.type, day, countLimit: g.count,
      sumLimit: g.sum?.max ?? null, ...usage(space, m, g.type, day) }));
  });
}
function currentMandate(space: Space, event: Event, stored: Stored, holder: string, principal: string) {
  const view = kernelRecords(space);
  const { mandate, device, publicKey, delegation } = stored;
  return event.actor.id === principal && Date.parse(mandate.expiresAt) > space.now().getTime() &&
    space.streamVersion(event.stream) === event.streamVersion &&
    view.delegation(holder, principal)?.version === delegation &&
    view.identity(principal)?.approvalKeys.some(k => k.device === device && k.publicKey === publicKey) &&
    !space.read({ stream: "identity:" + principal, afterSeq: event.seq }).some(e =>
      e.type === "identity.keyrevoked" && (e.data as { device: string }).device === device);
}

export function mandatePermitsField(space: Space, holder: string, principal: string | null,
  scope: { seat: string; task: string; type: string; field: string; value: string; intent?: string }) {
  const view = kernelRecords(space);
  if (!principal || !view.personPermits(principal, "gate.approve") ||
      !view.delegationPermits(holder, principal, scope.type)) return false;
  const history = space.read({ stream: "seat:" + scope.seat });
  const seat = history[0]?.data as SeatDefinition | undefined;
  const task = seat?.tasks.find(t => t.type === scope.task);
  if (!task || seat?.holder !== holder || (task.type !== scope.type && !task.alternatives?.includes(scope.type)))
    return false;
  const mode = history.findLast(e => ["seat.activated", "seat.shadowed"].includes(e.type) &&
    (e.data as { task: string }).task === scope.task);
  if (mode?.type !== "seat.activated") return false;

  return space.eventsOfType("mandate.granted").some(event => {
    const stored = event.data as Stored;
    const m = stored.mandate;
    if (scope.intent && (!m.intents.includes(scope.intent) || !view.intent(scope.intent)?.active)) return false;
    if (m.seat !== scope.seat || !m.intents.some(i => view.intent(i)?.active)) return false;
    const grant = m.grants.find(g => g.type === scope.type);
    if (!grant?.count) return false;
    const conditions = grant.conditions.filter(c => c.path[0] === scope.field);
    return conditions.every(c => c.path.length === 1 && c.op === "eq" && c.value === scope.value) &&
      currentMandate(space, event, stored, holder, principal);
  });
}

export function coverage(space: Space, command: Command, seat: SeatDefinition) {
  const view = kernelRecords(space);
  const now = space.now().toISOString();
  if (!command.principal || !view.personPermits(command.principal, "gate.approve") || (command.expiresAt && Date.parse(command.expiresAt) <= Date.parse(now))) return;
  for (const e of space.eventsOfType("mandate.granted")) {
    const stored = e.data as Stored;
    const m = stored.mandate;
    if (m.seat !== seat.id || !m.intents.includes(command.intent!.id) ||
        !currentMandate(space, e, stored, seat.holder, command.principal)) continue;
    const g = m.grants.find(g => g.type === command.type);
    if (!g || !g.conditions.every(c => {
      const v = field(command.input, c.path);
      if (c.op === "eq") return v !== undefined && canonicalJson(v) === canonicalJson(c.value);
      return typeof v === "number" && typeof c.value === "number" && (c.op === "lte" ? v <= c.value : v >= c.value);
    })) continue;
    const used = usage(space, m, g.type, now.slice(0, 10));
    const amount = g.sum ? field(command.input, g.sum.path) : 0;
    if (!whole(amount) || used.count >= g.count || (g.sum && amount > g.sum.max - used.sum)) continue;
    return { id: m.id, version: m.version, command, amount };
  }
}
