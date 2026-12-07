import type { KernelModule } from "@singularity/kernel";
import type { SimActor } from "./actor";
import type { Check } from "./invariants";

import type { CoverPoints } from "./coverage";

export interface World {
  coverage?: CoverPoints;
  faults?: Readonly<Record<string, number>>;
  name: string;
  userspace: readonly KernelModule[];
  calendar: { start: string };
  people: { owner: string };
  actors: readonly (SimActor | readonly SimActor[])[];
  observations?: readonly { operation: string; input: Record<string, unknown> }[];
  invariants?: readonly Check[];
  /**
   * The command types that cross a border, from the world's own reference model. The simulator
   * checks that each one ran only after a person's signed approval, whether or not it was held.
   */
  borders: readonly string[];
  stepLimits?: { simulatedMs?: number; realMs?: number };
}
export function world(definition: World): World { return definition; }
