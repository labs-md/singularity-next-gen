import type { KernelModule } from "@singularity/kernel";
import type { SimActor } from "./actor";
import type { Check } from "./invariants";
import type { CoverPoints } from "./coverage";
import { validateMeasurements, type WorldMeasurements } from "./measure";

export type Border = string | { operation: string; when: (input: unknown) => boolean };

export interface World {
  /** Business milestone names and the events that prove them over a quarter. */
  milestones?: Readonly<Record<string, string>>;
  /** Milestones also required in the first 30 days. Defaults to all milestones. */
  firstMonthMilestones?: readonly string[];
  measurements?: WorldMeasurements;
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
  borders: readonly Border[];
  stepLimits?: { simulatedMs?: number; realMs?: number };
}
export const faultNames = ["duplicateMessage", "lateMessage", "wrongReference", "wrongAmount", "factChanges",
  "lateApproval", "agentOverreach", "workerSilent", "workerWrong", "staffDeclines", "doubleBooking"] as const;
export type FaultName = typeof faultNames[number];
const known = new Set<string>(faultNames);
export function isFaultName(name: string): name is FaultName { return known.has(name); }

export function validateFaults(definition: World) {
  for (const [name, rate] of Object.entries(definition.faults ?? {})) {
    if (!isFaultName(name)) throw new Error("Unknown fault " + name);
    if (!Number.isFinite(rate) || rate < 0 || rate > 1) throw new Error("Invalid fault rate for " + name);
  }
}

export function world(definition: World): World {
  validateFaults(definition);
  validateMeasurements(definition.measurements);
  return definition;
}
