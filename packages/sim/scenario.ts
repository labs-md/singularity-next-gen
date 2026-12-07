import { isObject } from "@singularity/kernel";
import type { Behavior } from "./actor";
import type { FaultName } from "./world";
import type { Check } from "./invariants";

export interface Step {
  actor: string;
  after?: number;
  run: Behavior;
  /** Force this draw in this step, or in the named actor's direct reaction to its event. */
  fault?: { name: FaultName; reaction?: { actor: string; event: string } };
}

/** Inject a scripted fault when the scheduler reaches this actor's step. */
export function inject(name: FaultName, step: Step): Step {
  return { ...step, fault: { name }, run(ctx) { if (ctx.fault(name)) return step.run(ctx); } };
}
export interface Scenario {
  name: string;
  world: string;
  seed: number;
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
