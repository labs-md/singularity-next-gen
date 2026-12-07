import { canonicalJson, isObject } from "@singularity/kernel";
import { terms } from "./studio";
import type { Check, Line } from "@singularity/sim";

function observation(lines: readonly Line[], operation: string) {
  const row = lines.findLast(l => l.kind === "result" && l.operation === operation);
  return row?.kind === "result" && isObject(row.output) && isObject(row.output.value) ? row.output.value : undefined;
}
type Session = { id: string; coach: string; client: string; slot: string; state: string };

// Predict entitlements and appointments from callers' requests, including refused attempts.
export const scoreboard: Check = { name: "studio-scoreboard", inspect(lines) {
  const credits = new Map<string, number>(), sessions = new Map<string, Session>();
  const payments = new Map<string, { account: unknown; amount: unknown }>(), matched = new Set<string>();
  const open = (row: Session) => ["pending", "confirmed"].includes(row.state);
  const free = (client: string) => (credits.get(client) ?? 0) - [...sessions.values()].filter(s => s.client === client && open(s)).length;
  for (const l of lines) {
    if (l.kind === "event" && l.historical && isObject(l.event.data)) {
      const { type, data } = l.event;
      const client = String(data.client), id = String(data.id), row = sessions.get(id);
      if (type === "movement.posted" && data.debit === "cash") payments.set(id, { account: data.credit, amount: data.amount });
      if (type === "package.matched") {
        matched.add(String(data.movement));
        credits.set(client, (credits.get(client) ?? 0) + 2);
      }
      if (type === "package.returned") credits.set(client, (credits.get(client) ?? 0) - Number(data.count));
      if (type === "session.booked") sessions.set(id, { id, client, coach: String(data.coach), slot: String(data.slot), state: "pending" });
      if (!row) continue;
      if (type === "session.moved") { row.slot = String(data.slot); row.state = "pending"; }
      if (type === "session.confirmed") row.state = "confirmed";
      if (type === "session.declined") row.state = "declined";
      if (type === "session.released") row.state = "cancelled";
      if (type === "session.closed" || type === "session.cancelled") {
        row.state = type === "session.closed" ? String(data.outcome) : "late-cancel";
        credits.set(row.client, (credits.get(row.client) ?? 0) - 1);
      }
      continue;
    }
    if (l.kind !== "action" || !isObject(l.input) || !isObject(l.input.input)) continue;
    const data = l.input.input, actor = l.caller.actor.id;
    const id = String(data.id), client = String(data.client), slot = String(data.slot), coach = String(data.coach);
    const row = sessions.get(id);
    function available(target: string) {
      const time = target === "coach-dawn" ? "09" : target === "coach-dusk" ? "17" : "";
      return time && Date.parse(slot) > Date.parse(l.at) && slot.endsWith("T" + time + ":00:00.000Z") &&
        ![...sessions.values()].some(s => s.id !== id && s.coach === target && s.slot === slot && !["declined", "cancelled"].includes(s.state));
    }
    switch (l.operation) {
      case "movement.post":
        if (actor === "bank" && data.debit === "cash") payments.set(id, { account: data.credit, amount: data.amount });
        break;
      case "package.match": {
        const key = String(data.movement), receipt = payments.get(key);
        if (["owner", "books"].includes(actor) && !matched.has(key) && receipt?.account === "advance-" + client && receipt.amount === 274) {
          credits.set(client, (credits.get(client) ?? 0) + 2);
          matched.add(key);
        }
        break;
      }
      case "session.book":
        if (actor === "owner" && !row && free(client) > 0 && available(coach)) sessions.set(id, { id, client, coach, slot, state: "pending" });
        break;
      case "session.move": {
        const remaining = row ? Date.parse(row.slot) - Date.parse(l.at) : 0;
        const late = row?.client === actor && remaining <= terms.lateCancelHours * 3_600_000;
        if (row && open(row) && [row.client, row.coach].includes(actor) && remaining > 0 && !late && available(row.coach)) {
          row.slot = slot;
          row.state = "pending";
        }
        break;
      }
      case "session.confirm":
      case "session.decline":
        if (row?.coach === actor && row.state === "pending" && (l.operation === "session.decline" || l.at < row.slot)) {
          row.state = l.operation === "session.confirm" ? "confirmed" : "declined";
        }
        break;
      case "session.cancel":
        if (row?.client === actor && row.state === "pending" && l.at >= row.slot) {
          row.state = "cancelled";
          break;
        }
        if (row?.client === actor && open(row) && l.at < row.slot) {
          if (Date.parse(row.slot) - Date.parse(l.at) > terms.lateCancelHours * 3_600_000) {
            row.state = "cancelled";
            break;
          }
          row.state = "late-cancel";
          credits.set(row.client, credits.get(row.client)! - 1);
        }
        break;
      case "session.close":
        if (row?.coach === actor && row.state === "confirmed" && l.at >= row.slot) {
          row.state = String(data.outcome);
          credits.set(row.client, credits.get(row.client)! - 1);
        }
        break;
      case "package.return":
        if (actor === "owner" && free(client) > 0) credits.set(client, credits.get(client)! - free(client));
        break;
    }
  }
  const findings: string[] = [];
  const ledger = observation(lines, "erp.ledger");
  const accounts = ledger?.accounts;
  const earned = isObject(accounts) && accounts.earned;
  const charged = [...sessions.values()].filter(s => ["attended", "absent", "late-cancel"].includes(s.state)).length;
  if (!isObject(earned) || earned.balance !== -137 * charged) findings.push("Earned revenue differs from charged sessions");
  for (const [name, expected] of [["sessions", Object.fromEntries(sessions)], ["credits", Object.fromEntries(credits)]] as const) {
    const actual = observation(lines, "studio." + name);
    if (!actual || canonicalJson(expected) !== canonicalJson(actual)) findings.push(name + " differ from the studio register");
  }
  return findings;
} };

// Check every promise when it is made. A later cancellation cannot hide a collision.
export const promises: Check = { name: "coach-slot-promised-once", inspect(lines) {
  const appointments = new Map<string, { coach: string; slot: string }>();
  const findings: string[] = [];
  for (const line of lines) {
    if (line.kind !== "event" || !isObject(line.event.data)) continue;
    const { type, data } = line.event;
    const id = String(data.id);
    if (type === "session.closed" && line.event.at < (appointments.get(id)?.slot ?? "")) findings.push("Closed before session start");
    if (type === "session.declined" || type === "session.released") appointments.delete(id);
    if (type !== "session.booked" && type !== "session.moved") continue;
    const coach = type === "session.booked" ? String(data.coach) : appointments.get(id)?.coach;
    if (!coach) { findings.push("Moved an unknown appointment"); continue; }
    const slot = String(data.slot);
    if ([...appointments].some(([other, row]) => other !== id && row.coach === coach && row.slot === slot)) {
      findings.push("Two promises for " + coach + " at " + slot);
    }
    appointments.set(id, { coach, slot });
  }
  return findings;
} };

// The built-in check verifies the signature. Bind each outgoing amount to an owner release
// and to the service or returned credits that earned it.
export const cash: Check = { name: "studio-disbursements", inspect(lines) {
  const owed = new Map<string, number>(), holds = new Map<string, unknown>(), paid = new Set<string>();
  const findings: string[] = [];
  for (const l of lines) {
    if (l.kind !== "event" || !isObject(l.event.data)) continue;
    const { type, data, actor, stream, command } = l.event;
    if (type === "session.closed" && data.outcome === "attended") {
      const account = "fee-" + actor.id;
      owed.set(account, (owed.get(account) ?? 0) + 53);
    }
    if (type === "package.returned") {
      const account = "advance-" + data.client;
      owed.set(account, (owed.get(account) ?? 0) + Number(data.count) * 137);
    }
    if (type === "gate.held" && isObject(data.command) && data.command.type === "movement.post") holds.set(stream, data.command.input);
    if (type === "movement.posted" && data.credit === "cash") {
      const account = String(data.debit), amount = Number(data.amount), gate = "gate:" + command;
      const request = holds.get(gate);
      if (!request || canonicalJson(request) !== canonicalJson(data)) findings.push("Cash left without a matching hold");
      if (!(amount > 0 && amount <= (owed.get(account) ?? 0))) findings.push("Payment exceeds earned amount");
      owed.set(account, (owed.get(account) ?? 0) - amount);
      paid.add(gate);
    }
    if (type === "gate.approved" && actor.id === "owner" && actor.kind === "person") paid.delete(stream);
  }
  return [...findings, ...Array.from(paid, id => "Missing owner approval for " + id)];
} };

