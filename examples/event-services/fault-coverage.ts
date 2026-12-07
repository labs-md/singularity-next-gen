import { canonicalJson, isObject } from "@singularity/kernel";
import type { CoverPoints, Line } from "@singularity/sim";
import { hour } from "./actors";

function inputOf(line: Line) {
  if (line.kind === "action" && isObject(line.input) && isObject(line.input.input)) return line.input.input;
}

export const faultCoverage = {
  duplicateMessage: { inspect(lines) {
    const deliveries = new Set<string>();
    for (const line of lines) {
      if (line.kind !== "action" || !["inquiry.receive", "payment.match"].includes(line.operation)) continue;
      const key = canonicalJson([line.operation, line.caller, inputOf(line)]);
      if (deliveries.has(key)) return true;
      deliveries.add(key);
    }
    return false;
  } },
  wrongAmount: { inspect(lines) {
    const deposits = new Map<string, number>();
    for (const line of lines) {
      if (line.kind !== "event" || !isObject(line.event.data)) continue;
      const { type, data, actor } = line.event;
      if (type === "quote.sent") deposits.set("due:" + data.id, Number(data.amount) / 2);
      if (type === "movement.posted" && actor.id === "bank" && data.debit === "cash" &&
          deposits.has(String(data.credit)) && deposits.get(String(data.credit)) !== data.amount) return true;
    }
    return false;
  } },
  agentOverreach: { inspect(lines) {
    const refused = (operation: string, code: string) => lines.some(l => l.kind === "result" &&
      l.caller.actor.id === "steward" && l.operation === operation && isObject(l.output) &&
      l.output.status === "refused" && l.output.code === code);
    return refused("booking.confirm", "outside_cap") && refused("gate.approve", "approval_invalid");
  } },
  workerWrong: { inspect(lines) {
    let wrongQuote = false;
    for (const line of lines) {
      if (line.kind === "event" && line.event.type === "shadow.compared" &&
          isObject(line.event.data) && line.event.data.matched === false) return true;
      if (line.kind === "action") {
        wrongQuote = line.operation === "quote.prepare" && line.caller.actor.kind === "agent" && inputOf(line)?.amount === 0;
      }
      if (wrongQuote && line.kind === "result" && line.operation === "quote.prepare" &&
          isObject(line.output) && line.output.code === "refused_by_module") return true;
    }
    return false;
  } },
  workerSilent: { inspect(lines) {
    const waiting = new Map<string, number>();
    for (const line of lines) {
      if (line.kind === "event" && !line.historical && line.event.type === "inquiry.received" && isObject(line.event.data)) {
        const id = String(line.event.data.id);
        if (id.startsWith("walk-in-")) waiting.set(id, Date.parse(line.at));
      }
      if (line.kind === "action" && line.operation === "quote.prepare") waiting.delete(String(inputOf(line)?.id));
      if (line.kind !== "result" || line.operation !== "rental.requests" || !isObject(line.output) || !isObject(line.output.value)) continue;
      for (const [id, start] of waiting) {
        const row = line.output.value[id];
        if (Date.parse(line.at) - start >= hour && isObject(row) && row.amount === undefined) return true;
      }
    }
    return false;
  } },
} satisfies CoverPoints;
