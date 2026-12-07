import {
  delegationStream, identityStream, intentStream, kernelRecords, roleStream,
  type ApprovalKey, type IdentityKind, type IntentFields,
} from "./records";
import { StreamConflict, type EventInput, type Space } from "./space";

export type AdministrationCommand = {
  id: string;
  actor: EventInput["actor"];
  principal: string | null;
  expects?: Readonly<Record<string, number>>;
} & (
  | { type: "identity.register"; input: { id: string; kind: IdentityKind } }
  | { type: "identity.deactivate"; input: { id: string } }
  | { type: "identity.assign"; input: { id: string; roles: string[] } }
  | { type: "identity.revokekey"; input: { id: string; device: string } }
  | { type: "identity.registerkey"; input: { id: string } & ApprovalKey }
  | { type: "role.set"; input: { id: string; permits: string[] } }
  | { type: "delegation.grant"; input: { agent: string; principal: string; cap: string[] } }
  | { type: "delegation.revoke"; input: { agent: string; principal: string } }
  | { type: "intent.set" | "intent.change"; input: { id: string } & IntentFields }
  | { type: "intent.retire"; input: { id: string } }
);

export class AdministrationRefusal extends Error {}

function required(value: string) {
  if (typeof value !== "string" || !value.trim()) throw new AdministrationRefusal("Expected nonempty text");
}

function names(values: string[]) {
  if (!Array.isArray(values)) throw new AdministrationRefusal("Expected a list of names");
  for (const value of values) required(value);
  return [...new Set(values)];
}

// Trusted command handler. The caller supplies the authenticated command context.
export function administer(space: Space, command: AdministrationCommand) {
  const view = kernelRecords(space);
  const observed: Record<string, number> = {};
  required(command.id);
  if ("id" in command.input) required(command.input.id);

  function active(id: string, kind?: IdentityKind) {
    required(id);
    const identity = view.identity(id);
    if (!identity?.active || (kind && identity.kind !== kind)) throw new AdministrationRefusal("Expected active " + (kind ?? "identity"));
    observed[identityStream(id)] = identity.version;
    return identity;
  }
  function record(stream: string, type: string, data: unknown) {
    checkObserved();
    return space.append({ type, stream, data, v: 1, command: command.id, intent: null,
      actor: command.actor, principal: command.principal }, { ...observed, ...command.expects });
  }
  // Both the decision's snapshot and any caller-supplied preconditions must hold.
  function checkObserved() {
    for (const [stream, expected] of Object.entries(command.expects ?? {})) {
      if (Object.hasOwn(observed, stream) && observed[stream] !== expected) {
        throw new StreamConflict(stream, expected, observed[stream]);
      }
    }
  }
  // A space that has an owner must keep at least one active owner after any change.
  function keepAnOwner(stillOwner: (person: string) => boolean) {
    const owners = view.owners();
    if (owners.length && !owners.some(stillOwner)) throw new AdministrationRefusal("The space must keep an active owner");
  }
  switch (command.type) {
    case "identity.register": {
      const { id, kind } = command.input;
      observed[identityStream(id)] = 0;
      return record(identityStream(id), "identity.registered", { kind });
    }
    case "identity.deactivate": {
      const { id } = command.input;
      active(id);
      keepAnOwner(person => person !== id);
      return record(identityStream(id), "identity.deactivated", {});
    }
    case "identity.assign": {
      const { id, roles } = command.input;
      const holder = active(id);
      const assigned = names(roles);
      if (holder.kind !== "person" && assigned.some(view.grantsAll)) {
        throw new AdministrationRefusal("Only a person can hold a role that permits everything");
      }
      for (const name of assigned) {
        const role = view.role(name);
        if (!role) throw new AdministrationRefusal("Unknown role");
        observed[roleStream(name)] = role.version;
      }
      keepAnOwner(person => person !== id || assigned.some(view.grantsAll));
      return record(identityStream(id), "identity.assigned", { roles: assigned });
    }
    case "identity.registerkey": {
      const { id, device, publicKey } = command.input;
      const person = active(id, "person");
      required(device);
      if (person.approvalKeys.some(key => key.device === device)) throw new AdministrationRefusal("Device already registered");
      const bytes = Buffer.from(publicKey, "base64");
      if (bytes.length !== 32 || bytes.toString("base64") !== publicKey) throw new AdministrationRefusal("Expected raw Ed25519 public key");
      if (view.identities().some(holder => holder !== id && view.identity(holder)!.approvalKeys.some(key => key.publicKey === publicKey))) {
        throw new AdministrationRefusal("Another identity already holds this public key");
      }
      return record(identityStream(id), "identity.keyregistered", { device, publicKey });
    }
    case "identity.revokekey": {
      const { id, device } = command.input;
      if (!active(id, "person").approvalKeys.some(key => key.device === device)) {
        throw new AdministrationRefusal("Unknown approval device");
      }
      return record(identityStream(id), "identity.keyrevoked", { device });
    }
    case "role.set": {
      const { id, permits } = command.input;
      const next = names(permits);
      if (next.includes("*") && view.identities().some(holder => {
        const identity = view.identity(holder)!;
        return identity.kind !== "person" && identity.roles.includes(id);
      })) throw new AdministrationRefusal("Only a person can hold a role that permits everything");
      keepAnOwner(person => view.identity(person)!.roles.some(name => name === id ? next.includes("*") : view.grantsAll(name)));
      return record(roleStream(id), "role.set", { permits: next });
    }
    case "delegation.grant":
    case "delegation.revoke": {
      const { agent, principal } = command.input;
      const stream = delegationStream(agent, principal);
      if (command.type === "delegation.revoke") {
        const grant = view.delegation(agent, principal);
        if (!grant) throw new AdministrationRefusal("No current delegation");
        observed[stream] = grant.version;
        return record(stream, "delegation.revoked", {});
      }
      // The delegate is any non-person: an agent, code or a connector.
      if (active(agent).kind === "person") throw new AdministrationRefusal("A person cannot be a delegate");
      const person = active(principal, "person");
      const cap = names(command.input.cap);
      // A principal can only delegate what their roles permit right now.
      for (const name of person.roles) {
        const role = view.role(name);
        if (role) observed[roleStream(name)] = role.version;
      }
      for (const type of cap) {
        if (!view.personPermits(principal, type)) throw new AdministrationRefusal("Cap exceeds the principal's roles: " + type);
      }
      return record(stream, "delegation.granted", { agent, principal, cap });
    }
    case "intent.set":
    case "intent.change":
    case "intent.retire": {
      const { id } = command.input;
      const stream = intentStream(id);
      if (command.type === "intent.set") observed[stream] = 0;
      else {
        const current = view.intent(id);
        if (!current?.active) throw new AdministrationRefusal("Expected active intent");
        observed[stream] = current.version;
      }
      if (command.type === "intent.retire") return record(stream, "intent.retired", {});
      const { id: _, ...definition } = command.input;
      active(definition.owner, "person");
      for (const value of Object.values(definition)) required(value);
      return record(stream, command.type === "intent.set" ? "intent.set" : "intent.changed", definition);
    }
  }
}
