import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { approvalDigest, mandateDigest, type Mandate, type Command } from "@singularity/kernel";
import { random } from "./random";

export function personKey(seed: number, name: string, device = "simulated") {
  const source = random(seed, "approval", name);
  const bytes = Buffer.alloc(32);
  for (let i = 0; i < bytes.length; i += 8) bytes.writeBigUInt64LE(source.next(), i);
  const key = createPrivateKey({ format: "der", type: "pkcs8",
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), bytes]) });
  return signingDevice(key, name, device);
}

export function signingDevice(key: ReturnType<typeof createPrivateKey>, name: string, device: string) {
  const publicKey = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

  return {
    registration: { id: name, device, publicKey },
    mandate(space: string, mandate: Mandate) {
      return { device, signature: sign(null, mandateDigest(space, name, device, mandate), key).toString("base64") };
    },
    proof(space: string, command: Command) {
      return { device, held: command.id, signature: sign(null, approvalDigest(space, command), key).toString("base64") };
    },
  };
}
