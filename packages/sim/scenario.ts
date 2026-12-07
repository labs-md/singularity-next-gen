import { isObject } from "@singularity/kernel";
import type { Behavior } from "./actor";
import type { FaultName } from "./world";
import type { Check } from "./invariants";

export interface Step { actor: string; after?: number; run: Behavior }
export interface Scenario {
  name: string;
  world: string;
  seed: number;
  faults?: readonly FaultName[];
  steps: readonly Step[];
  expect?: readonly Check[];
}
export function scenario(name: string, options: Omit<Scenario, "name">): Scenario {
  return { name, ...options };
}
export function refused(operation: string, code: string): Check {
  return { name: operation + " refused with " + code, inspect(lines) {
    return lines.some(line => line.kind === "result" && line.operation === operation &&
      isObject(line.output) && line.output.code === code && line.output.status === "refused")
      ? [] : ["Expected refusal was absent"];
  } };
}
