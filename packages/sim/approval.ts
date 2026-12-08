import { mandateReleases } from "./mandates";
import { createPublicKey, verify } from "node:crypto";
import { approvalDigest, canonicalJson, isObject, type Command } from "@singularity/kernel";
import type { Check } from "./invariants";
import type { Border } from "./world";

// Every command that crosses a border must run only after a person's signed approval.
// `borders` comes from the world's own reference, not from the system under test, so a kernel
// that skipped the gate for a border command is caught even though nothing was ever held.
// The kernel writes the released events and the approval receipt in one transaction.
export function approvals(borders: readonly Border[]): Check {
  // A condition that fails is reported, and the command is treated as a border so nothing escapes.
  const broken = new Set<string>();
  function crosses(operation: string, envelope: unknown) {
    return borders.some(border => {
      if (typeof border === "string") return border === operation;
      if (border.operation !== operation) return false;
      try {
        const matches: unknown = border.when(isObject(envelope) ? envelope.input : undefined);
        if (typeof matches === "boolean") return matches;
        broken.add("Border condition for " + operation + " must return a boolean");
      } catch (error) {
        broken.add("Border condition for " + operation + " threw: " + String(error));
      }
      return true;
    });
  }
  // What a person is asked to approve must be exactly what was submitted: every field of the
  // command envelope, as the simulator sent it.
  type Action = { operation: string; input: unknown; caller: { actor: unknown; principal: unknown } };
  function sameCommand(held: unknown, action: Action) {
    if (!isObject(held) || !isObject(action.input)) return false;
    const sent = action.input;
    const fields = (c: Record<string, unknown>) => ["id", "type", "input", "actor", "principal", "intent", "expects", "expiresAt", "task"]
      .map(key => c[key] ?? null);
    try {
      return canonicalJson(fields(held)) === canonicalJson(fields({ ...sent, type: action.operation,
        actor: action.caller.actor, principal: action.caller.principal }));
    } catch { return false; } // A record that is not valid JSON cannot match.
  }
  return {
  name: "border-commands-have-signed-approval",
  exercised: lines => lines.some(line =>
    (line.kind === "action" && crosses(line.operation, line.input)) ||
    (line.kind === "event" && line.event.type.startsWith("gate."))),
  inspect(lines) {
    const mandates = mandateReleases(lines);
    const borderCommands = new Set<string>();
    let submittedBorder = false;
    const approved = new Set<string>();
    const keys = new Map<string, string>();
    const held = new Map<string, Command>();
    const closed = new Set<string>();
    const executed = new Set<string>();
    const findings: string[] = [];
    // What the simulator saw itself, independent of the ids the system writes: when a border
    // command is answered "held", that interaction must record a hold and nothing else.
    let submitted: unknown;
    let submittedTask = false;
    let heldBorder: { operation: string; gateHeld: boolean } | undefined;
    let lastAction: Extract<typeof lines[number], { kind: "action" }> | undefined;
    // A border command for a task in shadow mode is accepted as a proposal: the interaction must
    // then record shadow proposals and nothing else.
    let proposed: { operation: string; proposals: number; other: boolean } | undefined;
    function endInteraction() {
      if (proposed && (proposed.other || !proposed.proposals)) findings.push("Border command accepted without a hold: " + proposed.operation);
      proposed = undefined;
      for (const id of executed) findings.push("Held command executed without approval: " + id);
      executed.clear();
      if (heldBorder && !heldBorder.gateHeld) findings.push("Border command answered held without a hold event: " + heldBorder.operation);
      heldBorder = undefined;
    }
    for (const line of lines) {
      if (line.kind === "action") {
        endInteraction();
        submitted = isObject(line.input) ? line.input.id : undefined;
        submittedTask = isObject(line.input) && isObject(line.input.task);
        submittedBorder = crosses(line.operation, line.input);
        lastAction = line;
        if (typeof submitted === "string") {
          if (submittedBorder) borderCommands.add(submitted);
          else borderCommands.delete(submitted);
        }
      }
      if (line.kind === "result" && submittedBorder && !(lastAction && mandates.accepted.has(lastAction))) {
        if (!isObject(line.output)) {
          findings.push("Border command answered without a hold: " + line.operation);
          continue;
        }
        // A border command is held or refused. Any other answer means it ran without a hold,
        // unless it is a retry of a command a person already approved.
        const { status } = line.output;
        // A retry of a command that is already held answers held without recording a second hold.
        const retryOfApproved = typeof submitted === "string" && approved.has(submitted);
        if (status === "held") heldBorder = { operation: line.operation,
          gateHeld: typeof submitted === "string" && held.get("gate:" + submitted)?.id === submitted };
        else if (status === "refused" || retryOfApproved) { /* Nothing ran without a person's approval. */ }
        else if (status === "accepted" && submittedTask) proposed = { operation: line.operation, proposals: 0, other: false };
        else {
          findings.push("Border command " + (typeof status === "string" ? status : "answered") + " without a hold: " + line.operation);
        }
      }
      if (line.kind !== "event" || mandates.effects.has(line.event)) continue;
      const { type, stream, actor, data, command, spaceId, seq } = line.event;
      if (proposed) {
        if (type === "shadow.proposed") proposed.proposals++;
        else proposed.other = true;
      }
      if (heldBorder) {
        if (type === "gate.held") heldBorder.gateHeld = true;
        else findings.push("Held border command changed the space before approval: " + heldBorder.operation + " at event " + seq);
      }
      if (type === "identity.keyregistered" && isObject(data) && typeof data.publicKey === "string") {
        keys.set(JSON.stringify([actor.id, data.device]), data.publicKey);
      } else if (type === "identity.keyrevoked" && isObject(data)) {
        keys.delete(JSON.stringify([actor.id, data.device]));
      } else if (type === "gate.held" && isObject(data)) {
        // A command is held once, in the interaction that submitted it, exactly as submitted. A later
        // hold record must never replace what the person was first asked to approve.
        if (!isObject(data.command) || stream !== "gate:" + data.command.id) {
          findings.push("Hold recorded on another command's stream: " + stream + " at event " + seq);
          continue;
        }
        if (held.has(stream)) {
          findings.push("Command held twice: " + stream + " at event " + seq);
          continue;
        }
        // Holds recorded before a fork were made outside this run and have no action to match.
        if (!line.historical && (!lastAction || !sameCommand(data.command, lastAction))) {
          findings.push("Held command differs from what was submitted: " + (lastAction?.operation ?? "no action") + " at event " + seq);
        }
        held.set(stream, data.command as unknown as Command);
      } else if (type === "gate.expired" || type === "gate.refused") {
        closed.add(stream);
      } else if (type === "gate.approved") {
        const request = held.get(stream);
        const raw = isObject(data) && keys.get(JSON.stringify([actor.id, data.device]));
        let valid = false;
        if (spaceId && !closed.has(stream) && request && raw && actor.kind === "person" && actor.id === (request.principal ?? request.actor.id) &&
            isObject(data) && typeof data.signature === "string") {
          try {
            const key = createPublicKey({ type: "spki", format: "der",
              key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(raw, "base64")]) });
            valid = verify(null, approvalDigest(spaceId, request), key, Buffer.from(data.signature, "base64"));
          } catch { /* A malformed key or command cannot prove approval. */ }
        }
        closed.add(stream);
        if (!valid) findings.push("Invalid approval at event " + seq);
        if (request) {
          executed.delete(request.id);
          if (valid) approved.add(request.id);
        }
      } else if (command && held.has("gate:" + command)) {
        executed.add(command);
      } else if (type === "shadow.proposed") {
        // A shadow proposal records an observation without executing the border command.
        continue;
      } else if (command && borderCommands.has(command) && !approved.has(command)) {
        findings.push("Border command ran without a signed approval: " + command + " at event " + seq);
      }
    }
    endInteraction();
    return [...broken, ...findings, ...mandates.findings];
  },
  };
}

/** The approval check with no border list: only commands that were held are checked. */
export const signedRelease = approvals([]);
