import type { KernelModule } from "@singularity/kernel";
import type { SimActor } from "./actor";
import type { Check } from "./invariants";

export interface World {
  name: string;
  userspace: readonly KernelModule[];
  calendar: { start: string };
  people: { owner: string };
  actors: readonly (SimActor | readonly SimActor[])[];
  observations?: readonly { operation: string; input: Record<string, unknown> }[];
  invariants?: readonly Check[];
}
export function world(definition: World): World { return definition; }
