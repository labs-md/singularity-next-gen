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

// Every event must belong to the interaction that caused it: the command the action submitted,
// or, when a person approves, the held command that approval names. This uses only what the
// simulator saw, so a system that runs something unasked under no id, an unknown id, or the id
// of a command outside the interaction is caught. Events before the first action are setup.
export const eventsBelongToCommands: Check = {
  name: "events-belong-to-commands",
  exercised: lines => lines.some(line => line.kind === "action") && lines.some(line => line.kind === "event"),
  inspect(lines) {
    const findings: string[] = [];
    const held = new Set<string>();
    let action: Extract<Line, { kind: "action" }> | undefined;
    for (const line of lines) {
      if (line.kind === "action") action = line;
      if (line.kind !== "event" || !action) continue;
      const { type, seq, command } = line.event;
      const own = command !== null && isObject(action.input) && action.input.id === command;
      const released = command !== null && action.operation === "gate.approve" && held.has(command) &&
        isObject(action.input) && isObject(action.input.input) && action.input.input.held === command;
      if (type === "gate.held" && own) held.add(command);
      if (!own && !released) findings.push("Event " + seq + " (" + type + ") does not belong to " + action.operation);
    }
    return findings;
  },
};
