import { mandateFields } from "./mandates";
import { seatFields, seatV2 } from "./seats";
import type { EventCatalog } from "./catalog";
import type { Schema } from "./json";
import type { Actor, Space } from "./space";

export type IdentityKind = Exclude<Actor["kind"], "kernel">;
export interface ApprovalKey {
  device: string;
  /** Raw 32-byte Ed25519 public key in standard base64. */
  publicKey: string;
}
export interface Identity {
  kind: IdentityKind;
  active: boolean;
  roles: string[];
  approvalKeys: ApprovalKey[];
  version: number;
}
export interface IntentFields {
  goal: string;
  why: string;
  check: string;
  owner: string;
  whatWouldChange: string;
}

const string: Schema = { type: "string" };
const credentialIssued: Schema = { type: "object", properties: {
  id: string, identity: string, principal: string, expiresAt: string, digest: string, delegation: { type: "number" },
}, optional: ["principal", "expiresAt", "delegation"] };
const strings: Schema = { type: "array", items: string };
const intentFields = { goal: string, why: string, check: string, owner: string, whatWouldChange: string };
const fields = {
  ...seatFields, ...mandateFields,
  "gate.held": { command: { type: "json" } },
  "gate.approved": { device: string, signature: string },
  "gate.refused": { code: string },
  "gate.expired": {},
  "credential.revoked": {},
  "identity.registered": { kind: { type: "enum", values: ["person", "agent", "code", "connector"] } },
  "identity.deactivated": {},
  "identity.assigned": { roles: strings },
  "identity.keyrevoked": { device: string },
  "identity.keyregistered": { device: string, publicKey: string },
  "role.set": { permits: strings },
  "delegation.granted": { agent: string, principal: string, cap: strings },
  "delegation.revoked": {},
  "intent.set": intentFields,
  "intent.changed": intentFields,
  "intent.retired": {},
} satisfies Record<string, Record<string, Schema>>;

export function registerKernelRecords(catalog: EventCatalog) {
  catalog.register({ type: "credential.issued", v: 1, schema: credentialIssued, producer: "kernel", consumers: ["kernel"], owner: "kernel" });
  for (const [type, properties] of Object.entries(fields)) {
    catalog.register({ type, v: 1, schema: { type: "object", properties },
      producer: "kernel", consumers: ["kernel"], owner: "kernel" });
  }
  catalog.register({ type: "gate.held", v: 2, producer: "kernel", consumers: ["kernel"], owner: "kernel",
    schema: { type: "object", properties: { ...fields["gate.held"], display: { type: "object",
      properties: { text: string } } }, optional: ["display"] }, upcast: data => data });
  for (const [type, schema] of Object.entries(seatV2)) {
    catalog.register({ type, v: 2, schema, upcast: data => data, producer: "kernel", consumers: ["kernel"], owner: "kernel" });
  }
}

export function identityStream(id: string) { return "identity:" + id; }
export function roleStream(id: string) { return "role:" + id; }
export function intentStream(id: string) { return "intent:" + id; }
export function delegationStream(agent: string, principal: string) {
  return "delegation:" + JSON.stringify([agent, principal]);
}

type Range = { throughSeq?: number; throughTime?: Date };

// Read a fresh view each time so decisions also see writes from other handles.
export function kernelRecords(space: Space, range: Range = {}) {
  function history(stream: string) { return space.readLatest({ ...range, stream }); }

  function identity(id: string): Identity | undefined {
    let result: Identity | undefined;
    for (const event of history(identityStream(id))) {
      if (event.type === "identity.registered") {
        const { kind } = event.data as { kind: IdentityKind };
        result = { kind, active: true, roles: [], approvalKeys: [], version: event.streamVersion };
      } else if (result) {
        if (event.type === "identity.deactivated") result.active = false;
        if (event.type === "identity.assigned") result.roles = (event.data as { roles: string[] }).roles;
        if (event.type === "identity.keyregistered") result.approvalKeys.push(event.data as ApprovalKey);
        if (event.type === "identity.keyrevoked") {
          const { device } = event.data as { device: string };
          result.approvalKeys = result.approvalKeys.filter(key => key.device !== device);
        }
        result.version = event.streamVersion;
      }
    }
    return result;
  }
  function role(id: string) {
    const last = history(roleStream(id)).at(-1);
    if (last?.type !== "role.set") return undefined;
    return { permits: (last.data as { permits: string[] }).permits, version: last.streamVersion };
  }
  // A delegation only counts while both sides are active.
  function delegation(agent: string, principal: string) {
    const last = history(delegationStream(agent, principal)).at(-1);
    if (last?.type !== "delegation.granted") return undefined;
    const delegate = identity(agent);
    const person = identity(principal);
    if (!delegate || delegate.kind === "person" || !delegate.active || person?.kind !== "person" || !person.active) return undefined;
    return { ...last.data as { agent: string; principal: string; cap: string[] }, version: last.streamVersion };
  }
  // What an agent may do for a person: inside its cap and inside the person's current roles.
  function delegationPermits(agent: string, principal: string, type: string) {
    return !!delegation(agent, principal)?.cap.includes(type) && personPermits(principal, type);
  }
  function intent(id: string) {
    const events = history(intentStream(id));
    const definition = events.findLast(e => e.type === "intent.set" || e.type === "intent.changed");
    if (!definition) return undefined;
    const last = events.at(-1)!;
    return { ...definition.data as IntentFields, active: last.type !== "intent.retired", version: last.streamVersion };
  }
  // "*" is the owner's permission: every command type, now and later.
  function personPermits(person: string, type: string) {
    const holder = identity(person);
    return holder?.kind === "person" && holder.active &&
      holder.roles.some(id => { const permits = role(id)?.permits ?? []; return permits.includes(type) || permits.includes("*"); });
  }
  function identities() {
    return space.readLatest(range).filter(e => e.type === "identity.registered").map(e => e.stream.slice("identity:".length));
  }
  function grantsAll(roleId: string) { return !!role(roleId)?.permits.includes("*"); }
  function owners() { return identities().filter(isOwner); }
  function isOwner(person: string) {
    const holder = identity(person);
    return holder?.kind === "person" && holder.active && holder.roles.some(id => role(id)?.permits.includes("*"));
  }
  return { identities, identity, role, delegation, delegationPermits, intent, personPermits, isOwner, owners, grantsAll };
}
