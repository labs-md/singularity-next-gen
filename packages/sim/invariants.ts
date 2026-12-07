import { isObject } from "@singularity/kernel";
import type { Line } from "./trace";

export interface Check {
  name: string;
  inspect(lines: readonly Line[]): string[];
  exercised?(lines: readonly Line[]): boolean;
}
export const logVerifies: Check = {
  name: "log-verifies",
  inspect(lines) {
    const last = lines.findLast(line => line.kind === "result" && line.operation === "kernel.verifyLog");
    return last?.kind === "result" && isObject(last.output) && isObject(last.output.value) &&
      last.output.value.ok === true ? [] : ["The final log verification did not pass"];
  },
};

// The kernel records administration outside the intent lifecycle.
const administrative = new Set(["identity.registered", "identity.deactivated", "identity.assigned",
  "identity.keyregistered", "role.set", "delegation.granted", "delegation.revoked",
  "intent.set", "intent.changed", "intent.retired"]);
export const eventIntent: Check = {
  name: "events-name-intent",
  exercised: lines => lines.some(line => line.kind === "event" && !administrative.has(line.event.type)),
  inspect(lines) {
    const findings: string[] = [];
    for (const line of lines) {
      if (line.kind !== "event") continue;
      const { type, seq, intent } = line.event;
      if (!administrative.has(type) && !intent?.id) findings.push("Missing intent on event " + seq);
    }
    return findings;
  },
};
