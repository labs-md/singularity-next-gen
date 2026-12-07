import { canonicalJson, type Schema } from "./json";
import type { Command } from "./modules";
import { kernelRecords } from "./records";
import type { Space } from "./space";

export interface ApprovalProof {
  held: string;
  device: string;
  signature: string;
}

const string = { type: "string" } as const;
export const approvalSchema: Schema = { type: "object", properties: {
  held: string, device: string, signature: string,
} };

export function gateStream(commandId: string) { return "gate:" + commandId; }

// Clients sign these 32 bytes and send the signature in standard base64.
export function approvalDigest(spaceId: string, command: Command) {
  return Uint8Array.from(new Bun.CryptoHasher("sha256").update(canonicalJson({ spaceId, command })).digest());
}

export function expired(command: Command, now: Date) {
  return command.expiresAt !== undefined && Date.parse(command.expiresAt) <= now.getTime();
}

export function recordedHold(space: Space, id: string) {
  const event = space.read({ stream: gateStream(id) }).at(-1);
  if (event?.type !== "gate.held") return undefined;
  return { event, command: (event.data as { command: Command }).command };
}

export function pending(space: Space, id: string) {
  const hold = recordedHold(space, id);
  if (hold && !expired(hold.command, space.clock())) return hold;
}

export async function verifyApproval(space: Space, actor: string, proof: ApprovalProof) {
  const held = recordedHold(space, proof.held);
  const key = kernelRecords(space).identity(actor)?.approvalKeys.find(k => k.device === proof.device);
  if (!held || !key) return undefined;
  const signature = Buffer.from(proof.signature, "base64");
  if (signature.length !== 64 || signature.toString("base64") !== proof.signature) return undefined;
  const publicKey = await crypto.subtle.importKey("raw", Buffer.from(key.publicKey, "base64"), "Ed25519", false, ["verify"]);
  if (await crypto.subtle.verify("Ed25519", publicKey, signature, approvalDigest(space.id, held.command))) {
    return { eventHash: held.event.hash, publicKey: key.publicKey };
  }
}
