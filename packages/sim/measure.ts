import { isObject } from "@singularity/kernel";
import type { Line } from "./trace";

export type Counts = Record<string, number>;
type Ratios = Readonly<Record<string, readonly [string, string]>>;
export interface WorldMeasurements {
  count(lines: readonly Line[]): Counts;
  ratios?: Ratios;
}

export function defineMeasurements<K extends string>(
  count: (lines: readonly Line[]) => Record<K, number>,
  ratios: Readonly<Record<string, readonly [NoInfer<K>, NoInfer<K>]>> = {},
): WorldMeasurements {
  return { count, ratios };
}

export function measure(lines: readonly Line[], owner: string, start: number, world?: WorldMeasurements): Counts {
  let approvals = 0, otherOwnerActions = 0, setupOwnerMinutes = 0, shadowCases = 0, shadowMatches = 0;
  const end = Date.parse(lines.at(-1)?.at ?? new Date(start).toISOString());
  const holds = new Set<string>();
  for (const line of lines) {
    if (line.kind === "action" && line.caller.actor.kind === "person" && line.caller.actor.id === owner &&
        isObject(line.input) && "expects" in line.input && "intent" in line.input) {
      const approval = line.operation === "gate.approve";
      if (approval) approvals++;
      else otherOwnerActions++;
      if (line.setup) setupOwnerMinutes += approval ? 1 : 2;
    }
    if (line.kind !== "event") continue;
    const { type, data, stream } = line.event;
    // Worker agreement in shadow mode: every proposal is a case, and a case agrees when a person's
    // action matched it.
    if (type === "shadow.proposed") shadowCases++;
    if (type === "shadow.compared" && isObject(data) && data.matched === true) shadowMatches++;
    if (type === "gate.held" && isObject(data)) {
      const deadline = isObject(data.command) ? data.command.expiresAt : undefined;
      if (typeof deadline !== "string" || Date.parse(deadline) > end) holds.add(stream);
    }
    if (["gate.approved", "gate.refused", "gate.expired"].includes(type)) holds.delete(stream);
  }
  const estimatedOwnerMinutes = approvals + 2 * otherOwnerActions;
  return { ...world?.count(lines), approvals, otherOwnerActions, estimatedOwnerMinutes, setupOwnerMinutes,
    operatingOwnerMinutes: estimatedOwnerMinutes - setupOwnerMinutes, simulatedWeeks: (end - start) / 604_800_000,
    waitingHolds: holds.size, shadowCases, shadowMatches };
}

// Pool counts before dividing, so a short run has only its observed weight.
export function measurements(rows: readonly Counts[], world?: WorldMeasurements): Record<string, number | null> {
  const sums: Counts = Object.create(null);
  for (const row of rows) {
    for (const [name, value] of Object.entries(row)) sums[name] = (sums[name] ?? 0) + value;
  }
  const result: Record<string, number | null> = { ...sums };
  const ratios: Ratios = { ...world?.ratios, ownerMinutesPerWeek: ["operatingOwnerMinutes", "simulatedWeeks"],
    workerAgreement: ["shadowMatches", "shadowCases"] };
  for (const [name, [numerator, denominator]] of Object.entries(ratios)) {
    result[name] = sums[denominator] ? sums[numerator] / sums[denominator] : null;
  }
  return result;
}
