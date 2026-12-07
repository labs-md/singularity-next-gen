import type { FaultName } from "./world";
import { canonicalJson, type Event } from "@singularity/kernel";
import type { Caller } from "@singularity/interface";

export type Item =
  | { kind: "fault"; name: FaultName; actor: string; task: string }
  | ({ kind: "action"; input: unknown; setup?: true } & Interaction)
  | ({ kind: "result"; output: unknown } & Interaction)
  | { kind: "event"; event: Event; historical?: true }
  | { kind: "check"; name: string; findings: readonly string[]; vacuous?: boolean };
interface Interaction { caller: Caller; operation: string }
export type Line = Item & { at: string };

export function trace(now: () => Date) {
  const lines: Line[] = [];
  return {
    lines,
    record(item: Item) {
      lines.push(structuredClone({ ...item, at: item.kind === "event" ? item.event.at : now().toISOString() }));
    },
    jsonl: () => lines.map(line => canonicalJson(line) + "\n").join(""),
  };
}
