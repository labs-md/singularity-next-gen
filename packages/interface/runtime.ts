import { openKernel, isObject, type Actor } from "@singularity/kernel";
import { contact, crm, discussion, erp, knowledge, work } from "@singularity/modules";
import { operations, type Caller } from "./index";

export function configuredCaller(): Caller {
  const actor: unknown = JSON.parse(Bun.env.SNG_ACTOR ?? "null");
  if (!isObject(actor) || typeof actor.id !== "string" || !["person", "agent", "code", "connector"].includes(String(actor.kind))) {
    throw new Error("Set SNG_ACTOR to a JSON object with id and kind.");
  }
  return { actor: { id: actor.id, kind: actor.kind as Actor["kind"] }, principal: Bun.env.SNG_PRINCIPAL ?? null };
}

export function runtime(path = Bun.env.SNG_SPACE) {
  if (!path) throw new Error("Set SNG_SPACE to the space database path.");
  const kernel = openKernel(path, [contact, crm, discussion, erp, knowledge, work]);
  return { kernel, api: operations(kernel), authenticate: kernel.authenticate, close: () => kernel.space.close() };
}
