import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { kernelRecords } from "./records";
import type { Command } from "./modules";
import type { CommandResult } from "./intake";
import type { EventInput, Space } from "./space";
import type { Schema } from "./json";

const string = { type: "string" } as const;
export const credentialCommands = new Map<string, Schema>([
  ["credential.issue", { type: "object", properties: { id: string, identity: string, principal: string, expiresAt: string },
    optional: ["principal", "expiresAt"] }],
  ["credential.revoke", { type: "object", properties: { id: string } }],
]);


interface Credential { id: string; identity: string; principal?: string; expiresAt?: string }
// A delegate's credential is tied to the exact delegation it was issued under.
interface Stored extends Credential { digest: string; delegation?: number }
function hash(text: string) { return createHash("sha256").update(text).digest(); }
function current(space: Space, stream: string) {
  const last = space.readLatest({ stream }).at(-1);
  if (last?.type === "credential.issued") return last.data as Stored;
}

export function authenticateCredential(space: Space, token: string, now: Date) {
  if (!/^[a-f0-9]{64}\.[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const credential = current(space, "credential:" + token.slice(0, 64));
  if (!credential || !timingSafeEqual(hash(token), Buffer.from(credential.digest, "hex"))) return null;
  if (credential.expiresAt && Date.parse(credential.expiresAt) <= now.getTime()) return null;
  const records = kernelRecords(space);
  const actor = records.identity(credential.identity);
  if (!actor?.active) return null;
  if (actor.kind !== "person") {
    // A revoked delegation ends its credentials for good: granting it again issues a new delegation,
    // and old tokens do not come back.
    const delegation = credential.principal ? records.delegation(credential.identity, credential.principal) : undefined;
    if (!delegation || delegation.version !== credential.delegation) return null;
  }
  return { actor: { id: credential.identity, kind: actor.kind }, principal: credential.principal ?? null };
}

export function manageCredential(space: Space, command: Command, now: Date): CommandResult {
  const deny = (message: string) => ({ status: "refused", code: "outside_role", message } as const);
  const invalid = (message: string) => ({ status: "refused", code: "invalid_input", message } as const);
  const { actor, type } = command;
  if (actor.kind !== "person") return deny("Only a person can manage credentials.");
  const input = command.input as Credential;
  if (!input.id.trim()) return invalid("Expected a credential id.");
  const selector = hash(input.id).toString("hex");
  const stream = "credential:" + selector;
  const view = kernelRecords(space);
  function record(type: string, data: EventInput["data"], version: number) {
    return space.append({ type, data, stream, v: 1, actor, principal: command.principal,
      command: command.id, intent: null }, { [stream]: version });
  }
  if (type === "credential.revoke") {
    const credential = current(space, stream);
    if (!credential) return invalid("Expected an issued credential.");
    // The holder, the person who issued it for their delegate, or an owner can revoke it, whatever
    // state the delegation is in.
    if (!view.isOwner(actor.id) && credential.identity !== actor.id && credential.principal !== actor.id) {
      return deny("Expected the credential holder or their delegator.");
    }
    return { status: "accepted", events: [record("credential.revoked", {}, 1)] } as const;
  }
  const target = view.identity(input.identity);
  if (!target?.active) return invalid("Expected an active identity.");
  if (target.kind === "person" ? input.identity !== actor.id || input.principal !== undefined :
      input.principal !== actor.id || !view.delegation(input.identity, actor.id)) return deny("Expected your identity or your delegate.");
  if (input.expiresAt !== undefined) {
    const end = new Date(input.expiresAt);
    if (!Number.isFinite(end.getTime()) || end.toISOString() !== input.expiresAt || end <= now)
      return invalid("Expected a future ISO UTC expiry.");
  }
  if (space.streamVersion(stream)) return invalid("Credential id already used.");
  const token = selector + "." + randomBytes(32).toString("base64url");
  const delegation = target.kind === "person" ? undefined : view.delegation(input.identity, actor.id)!.version;
  const event = record("credential.issued", { ...input, digest: hash(token).toString("hex"),
    ...(delegation === undefined ? {} : { delegation }) }, 0);
  return { status: "accepted", events: [event], token } as const;
}
