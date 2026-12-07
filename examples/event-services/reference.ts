import { isObject } from "@singularity/kernel";
import type { Check, Line } from "@singularity/sim";

function observation(lines: readonly Line[], name: string) {
  const last = lines.findLast(l => l.kind === "result" && l.operation === name);
  if (last?.kind === "result" && isObject(last.output) && isObject(last.output.value)) return last.output.value;
}

// Predict prices and reservations from the actors' inputs alone.
export const scoreboard: Check = {
  name: "rental-scoreboard",
  inspect(lines) {
    const requests = new Map<string, { unit: string; date: string; version: number; amount?: number;
      sent?: boolean; booked?: boolean; deposit?: string; balance?: string }>();
    const proposals = new Map<string, { id: string; operation: string; version: number }>();
    const transfers = new Map<string, { reference: string; amount: number }>();
    const reserved = new Set<string>();
    const quoteSeats = new Map<string, { holder: string; task: string; live: boolean }>();
    for (const l of lines) {
      if (l.kind === "event" && isObject(l.event.data)) {
        const { stream, type, data } = l.event;
        if (type === "seat.created" && Array.isArray(data.tasks)) {
          const task = data.tasks.find(t => t.type === "quote.prepare" || t.alternatives?.includes("quote.prepare"));
          if (task) quoteSeats.set(stream, { holder: String(data.holder), task: task.type, live: false });
        }
        const seat = quoteSeats.get(stream);
        if (seat && data.task === seat.task && (type === "seat.activated" || type === "seat.shadowed")) {
          seat.live = type === "seat.activated";
        }
      }
      // At a fork the recorded facts supply the opening state for future predictions.
      if (l.kind === "event" && l.historical && isObject(l.event.data)) {
        const { type, data } = l.event;
        const id = String(data.id);
        const r = requests.get(id);
        if (type === "inquiry.received") requests.set(id, { unit: String(data.unit), date: String(data.date), version: 1 });
        if (type === "inquiry.rescheduled" && r) { r.date = String(data.date); r.version++; delete r.amount; }
        if (type === "quote.prepared" && r) r.amount = Number(data.amount);
        if (type === "quote.sent" && r) r.sent = true;
        if (type === "deposit.matched" && r) r.deposit = String(data.movement);
        if (type === "balance.matched" && r) r.balance = String(data.movement);
        if (type === "booking.confirmed" && r) { r.booked = true; reserved.add(JSON.stringify([r.date, r.unit])); }
        if (type === "movement.posted" && data.debit === "cash") transfers.set(id, { reference: String(data.credit), amount: Number(data.amount) });
        if (type === "gate.held" && isObject(data.command) && isObject(data.command.input)) {
          const command = data.command;
          const target = String(data.command.input.id);
          proposals.set(String(command.id), { id: target, operation: String(command.type), version: requests.get(target)?.version ?? 0 });
        }
        continue;
      }
      if (l.kind !== "action" || !isObject(l.input) || !isObject(l.input.input)) continue;
      const input = l.input.input;
      const id = String(input.id);
      const request = requests.get(id);
      switch (l.operation) {
        case "inquiry.receive":
          if (!request) requests.set(id, { unit: String(input.unit), date: String(input.date), version: 1 });
          break;
        case "inquiry.reschedule":
          if (request && !request.sent) {
            request.date = String(input.date);
            request.version++;
            delete request.amount;
          }
          break;
        case "quote.prepare": {
          if (!request || (l.caller.actor.kind !== "person" &&
              [...quoteSeats.values()].some(s => !s.live || s.holder !== l.caller.actor.id))) break;
          const price = request.unit === "light-kit" ? 2400 : 3600;
          if (input.amount === undefined || input.amount === price) request.amount = price;
          break;
        }
        case "quote.send":
        case "booking.confirm":
          if (request && (l.operation === "quote.send" || l.caller.actor.id === "owner")) {
            proposals.set(String(l.input.id), { id, operation: l.operation, version: request.version });
          }
          break;
        case "gate.approve": {
          if (l.caller.actor.id !== "owner") break;
          const offer = proposals.get(String(input.held));
          if (!offer) break;
          const r = requests.get(offer.id)!;
          if (offer.operation === "quote.send" && offer.version === r.version && r.amount) r.sent = true;
          const slot = JSON.stringify([r.date, r.unit]);
          if (offer.operation === "booking.confirm" && r.deposit && !reserved.has(slot)) {
            r.booked = true;
            reserved.add(slot);
          }
          break;
        }
        case "movement.post":
          if (l.caller.actor.id === "bank" && input.debit === "cash") {
            transfers.set(id, { reference: String(input.credit), amount: Number(input.amount) });
          }
          break;
        case "payment.match": {
          const payment = transfers.get(String(input.movement));
          if (!request?.sent || !payment || payment.reference !== "due:" + id || payment.amount * 2 !== request.amount) break;
          if (!request.deposit) request.deposit = String(input.movement);
          else if (request.booked && request.deposit !== input.movement) request.balance = String(input.movement);
          break;
        }
      }
    }
    const actual = observation(lines, "rental.requests");
    if (!actual) return ["Missing rental projection"];
    const findings: string[] = [];
    for (const id of new Set([...requests.keys(), ...Object.keys(actual)])) {
      const r = requests.get(id);
      const row = actual[id];
      if (!r || !isObject(row)) { findings.push("Unexpected or missing inquiry " + id); continue; }
      for (const key of ["date", "unit", "amount", "deposit", "balance"] as const) {
        if (r[key] !== row[key]) findings.push(id + " differs on " + key);
      }
      for (const key of ["sent", "booked"] as const) {
        if (Boolean(r[key]) !== Boolean(row[key])) findings.push(id + " differs on " + key);
      }
    }
    return findings;
  },
};

export const bookingRules: Check = {
  name: "unique-bookings-with-deposits",
  inspect(lines) {
    const slots = new Set<string>();
    const deposits = new Set<string>();
    const findings: string[] = [];
    for (const line of lines) {
      if (line.kind !== "event") continue;
      const { type, data } = line.event;
      if (!isObject(data)) continue;
      if (type === "deposit.matched") deposits.add(String(data.id));
      if (type !== "booking.confirmed") continue;
      const slot = JSON.stringify([data.date, data.unit]);
      if (slots.has(slot)) findings.push("Equipment promised twice for " + slot);
      if (!deposits.has(String(data.id))) findings.push("Missing deposit for " + data.id);
      slots.add(slot);
    }
    return findings;
  },
};

// The simulator separately checks the signature of each gate receipt.
export const borders: Check = {
  name: "customer-and-cash-borders",
  inspect(lines) {
    const required = new Map<string, string>();
    const held = new Map<string, string>();
    const findings: string[] = [];
    for (const l of lines) {
      if (l.kind !== "event") continue;
      const { type, command, stream, data } = l.event;
      if (type === "gate.held" && isObject(data) && isObject(data.command)) {
        held.set(stream, String(data.command.type));
      }
      const operation = type === "quote.sent" ? "quote.send" : type === "booking.confirmed" ? "booking.confirm" :
        type === "purchase.recorded" && isObject(data) && data.credit === "cash" ? "purchase.record" : undefined;
      if (type === "movement.posted" && isObject(data) && data.credit === "cash" &&
          !["movement.post", "purchase.record"].includes(held.get("gate:" + command) ?? "")) {
        findings.push("Missing hold for cash payment");
      }
      if (operation) {
        const key = "gate:" + command;
        if (held.get(key) !== operation) findings.push("Missing hold for " + type);
        required.set(key, type);
      }
      if (type === "gate.approved") required.delete(stream);
    }
    return [...findings, ...Array.from(required.values(), type => "Missing approval for " + type)];
  },
};

export const money: Check = {
  name: "money-balances",
  inspect(lines) {
    const ledger = observation(lines, "erp.ledger");
    if (!ledger || !isObject(ledger.accounts)) return ["Missing ledger"];
    let net = 0;
    let outstanding = 0;
    for (const account of Object.values(ledger.accounts)) {
      if (!isObject(account) || typeof account.balance !== "number" || !Number.isSafeInteger(account.balance)) return ["Invalid balance"];
      net += account.balance;
      if (account.kind === "receivable") outstanding += account.balance;
    }
    if (net !== 0 || outstanding !== ledger.receivables) return ["Ledger totals differ"];
    // Reconcile cash with the outside world: what the bank actually sent in, minus the cash the
    // business paid out. The ledger agreeing with itself is not enough.
    let sentIn = 0;
    let paidOut = 0;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      if (l.kind === "action" && l.caller.actor.id === "bank" && l.operation === "movement.post" &&
          isObject(l.input) && isObject(l.input.input) && l.input.input.debit === "cash") {
        const reply = lines.slice(i + 1).find(r => r.kind === "result" && r.operation === l.operation && r.caller.actor.id === "bank");
        if (reply?.kind === "result" && isObject(reply.output) && reply.output.status === "accepted") {
          sentIn += Number(l.input.input.amount);
        }
      }
      if (l.kind === "event" && l.historical && l.event.type === "movement.posted" && isObject(l.event.data) && l.event.data.debit === "cash") {
        sentIn += Number(l.event.data.amount);
      }
      if (l.kind === "event" && l.event.type === "movement.posted" && isObject(l.event.data) && l.event.data.credit === "cash") {
        paidOut += Number(l.event.data.amount);
      }
    }
    const cash = isObject(ledger.accounts.cash) ? Number(ledger.accounts.cash.balance) : 0;
    return cash === sentIn - paidOut ? [] : ["Cash does not match what the bank sent"];
  },
};
