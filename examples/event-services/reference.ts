import { canonicalJson, isObject } from "@singularity/kernel";
import type { Check, Line } from "@singularity/sim";

export const contactOutcome = (facts: Record<string, unknown>): Check => ( { name: "customer outcome", inspect(lines) {
  const inputs = lines.filter(l => l.kind === "action" && l.operation === "contact.receive");
  const messages = new Map<string, Record<string, unknown>>();
  for (const line of inputs) {
    if (line.kind !== "action" || !isObject(line.input) || !isObject(line.input.input)) return ["Missing declared values"];
    messages.set(String(line.input.input.message), facts);
  }
  if (!facts) return ["Missing customer"];
  const events = lines.flatMap(l => l.kind === "event" ? [l.event] : []);
  const count = (type: string) => events.filter(e => e.type === type).length;
  const reason = facts.asked && messages.size >= 2 ? "customer_asked" : facts.topic === "repairs" ? "no_answer" :
    facts.wantsQuote ? "outside_mandate" : facts.hold ? "quality_hold" : facts.declined ? "declined" : undefined;
  const refusedNotice = events.some(e => e.type === "mandate.revoked") && lines.some(l =>
    l.kind === "result" && l.operation === "contact.reply" && isObject(l.output) && l.output.code === "outside_mandate");
  for (const event of events) {
    if (!["contact.replied", "contact.escalated"].includes(event.type) || !isObject(event.data)) continue;
    const earlier = Array.isArray(event.data.earlier) ? event.data.earlier : [];
    for (const entry of [...earlier, event.data]) {
      if (!isObject(entry) || messages.get(String(entry.message))?.asked !== entry.asked) return ["Incorrect person-request classification"];
    }
  }
  const escalations = events.filter(e => e.type === "contact.escalated");
  if (messages.size !== (facts.reopen || facts.asked ? 2 : 1) || count("contact.received") !== messages.size ||
      count("contact.replied") !== messages.size - Number(refusedNotice) || count("contact.taken") !== Number(facts.takeover) ||
      count("contact.resolved") !== (reason ? Number(facts.takeover) : messages.size) ||
      count("task.routed") !== Number(!!reason) || escalations.length !== Number(!!reason)) return ["Incorrect conversation outcome"];
  if (reason && (escalations[0]!.data as { reason: string }).reason !== reason) return ["Incorrect escalation reason"];
  if (facts.wantsQuote && !lines.some(l => l.kind === "result" && l.operation === "quote.send" &&
      isObject(l.output) && l.output.code === "outside_mandate")) return ["Expected a refusal outside the mandate"];
  const outcomes = events.filter(e => e.type.startsWith("contact.") && !["contact.configured","contact.holdset"].includes(e.type));
  const sequence = reason ? [...(facts.asked ? ["contact.received","contact.replied"] : []),
    "contact.received",...(refusedNotice ? [] : ["contact.replied"]),"contact.escalated", ...(facts.takeover ? ["contact.taken","contact.resolved"] : [])] :
    [...messages.keys()].flatMap(() => ["contact.received","contact.replied","contact.resolved"]);
  if (!Bun.deepEquals(outcomes.map(e => e.type), sequence)) return ["Unexpected order of conversation events"];
  if (refusedNotice && !events.some(e => e.type === "task.routed" && isObject(e.data) &&
      String(e.data.definitionOfDone).includes("Tell the customer"))) return ["Missing notice instruction on routed task"];
  if (reason && !refusedNotice && !events.some(e => e.type === "contact.replied" && isObject(e.data) && e.data.kind === "handover")) return ["Missing handover notice"];
  if (!reason && events.some(e => e.type === "contact.replied" && (!isObject(e.data) || e.data.kind !== "answer" ||
      !Array.isArray(e.data.sources) || e.data.sources[0]?.id !== "collection-guide"))) return ["Missing collection guidance"];
  return [];
} });

function observation(lines: readonly Line[], name: string) {
  const last = lines.findLast(l => l.kind === "result" && l.operation === name);
  if (last?.kind === "result" && isObject(last.output) && isObject(last.output.value)) return last.output.value;
}

// Before dispatch, the lighting lead needs a continuity check and a label.
export const dispatchCheck: Check = {
  name: "dispatch-checklist",
  inspect(lines) {
    const project = observation(lines, "work.project");
    const row = Array.isArray(project?.done) && project.done.find(task => task.id === "inspect-lead");
    const proof = lines.find(line => line.kind === "event" && line.event.type === "task.proved" && line.event.stream === "task:inspect-lead");
    if (!row || row.dueAt !== "2027-01-05T09:00:00Z") return ["Missing finished lead inspection before dispatch"];
    if (proof?.kind !== "event" || !isObject(proof.event.data) ||
        !same(proof.event.data.checked, ["Test continuity", "Label lead"]) || Date.parse(proof.at) > Date.parse(row.dueAt)) {
      return ["Missing timely proof of both dispatch checks"];
    }
    return [];
  },
};

// Predict prices and reservations from the actors' inputs alone.
export const scoreboard: Check = {
  name: "rental-scoreboard",
  inspect(lines) {
    const requests = new Map<string, { unit: string; date: string; version: number; amount?: number;
      sent?: boolean; booked?: boolean; deposit?: string; balance?: string }>();
    const proposals = new Map<string, { id: string; operation: string; version: number }>();
    // The dispatch scenarios sign one send rule, either for one inquiry or for any inquiry. Its daily
    // count is shared by every version, and a revocation ends it.
    let dispatch: { target?: string; count: number } | undefined;
    const dispatched = new Map<string, number>();
    const transfers = new Map<string, { reference: string; amount: number }>();
    const deposits = new Map<string, { reference: string; remaining: number; amount: number }>();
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
        if (type === "mandate.revoked" && data.id === "send") dispatch = undefined;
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
      if (l.operation === "mandate.grant" && l.caller.actor.id === "owner" && isObject(input.mandate) && input.mandate.seat === "dispatch") {
        const grants = input.mandate.grants;
        const rule = Array.isArray(grants) && grants.find(g => g.type === "quote.send");
        if (rule) dispatch = { target: rule.conditions[0]?.value, count: rule.count };
      }
      const today = l.at.slice(0, 10);
      if (l.operation === "quote.send" && l.caller.actor.id === "quote-worker" && dispatch && (dispatched.get(today) ?? 0) < dispatch.count &&
          (!dispatch.target || dispatch.target === id) && request?.amount && !request.sent) {
        request.sent = true;
        dispatched.set(today, (dispatched.get(today) ?? 0) + 1);
      }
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
          const r = requests.get(offer.id);
          if (!r) break;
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
        case "payment.request":
          deposits.set(id, { reference: String(input.reference), amount: Number(input.amount),
            remaining: Number(input.amount) });
          break;
        case "payment.receive": {
          const deposit = deposits.get(String(input.request));
          const amount = Number(input.amount);
          if (deposit && input.status === "succeeded" && input.currency === "GTQ" && amount > 0 &&
              amount <= deposit.remaining) deposit.remaining -= amount;
          break;
        }
        case "deposit.matchrequest": {
          const deposit = deposits.get(id);
          const quote = deposit && requests.get(deposit.reference);
          if (deposit && quote?.sent && !quote.deposit && !deposit.remaining && deposit.amount * 2 === quote.amount) {
            quote.deposit = "payment-request:" + id;
          }
          break;
        }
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

function inspectionMatches(proof: unknown, unit: string) {
  if (typeof proof !== "string") return false;
  try {
    const record: unknown = JSON.parse(proof);
    if (!isObject(record) || record.unit !== unit || typeof record.inspection !== "string") return false;
    const checks = unit === "light-kit" ? ["lamps powered", "leads tested", "stands packed"] :
      ["inputs tested", "speakers paired", "cables packed"];
    const inspection = record.inspection.toLowerCase();
    return checks.every(check => inspection.includes(check));
  } catch { return false; }
}

export const preparation: Check = {
  name: "rental-preparation",
  inspect(lines) {
    const bookings = new Map<string, { due: number; unit: string; jobs: number; proofs: number; assigned: boolean }>();
    const assignments = new Map<string, { task: string; person: string; started?: number }>();
    const completions = new Map<string, { task: string; proof: unknown }>();
    const findings: string[] = [];
    for (const line of lines) {
      if (line.kind !== "event" || !isObject(line.event.data)) continue;
      const { type, data, actor, command } = line.event;
      const id = String(data.id);
      if (type === "booking.confirmed") bookings.set(id, { due: Date.parse(String(data.date)), unit: String(data.unit), jobs: 0, proofs: 0, assigned: false });
      const job = bookings.get(id);
      if (type === "task.created" && job) job.jobs++;
      if (type === "assignment.proposed") {
        const booking = bookings.get(String(data.task));
        if (booking) booking.assigned = true;
        assignments.set(id, { task: String(data.task), person: String(data.assignee) });
      }
      const assignment = assignments.get(id);
      if (assignment && actor.kind === "person" && actor.id === assignment.person) {
        if (type === "assignment.started") assignment.started = Date.parse(line.at);
        if (type === "assignment.completed" && assignment.started !== undefined && Date.parse(line.at) > assignment.started) {
          const booking = bookings.get(assignment.task);
          const packed = Date.parse(line.at);
          if (booking) {
            // Business limits, not the simulated crew's habits: any real inspection and pack takes at
            // least a quarter of an hour, and kit is packed within the week before collection.
            if (packed - assignment.started < 15 * 60_000) findings.push("Preparation too short for " + assignment.task);
            if (packed < booking.due - 7 * 86_400_000) findings.push("Preparation too early for " + assignment.task);
            if (!inspectionMatches(data.proof, booking.unit)) findings.push("Invalid inspection proof for " + assignment.task);
          }
          completions.set(String(command), { task: assignment.task, proof: data.proof });
        }
      }
      if (type === "task.proved" && job) {
        job.proofs++;
        const completion = completions.get(String(command));
        if (completion?.task !== id || completion.proof !== data.proof) findings.push("Missing assigned work for " + id);
        if (Date.parse(line.at) >= job.due) findings.push("Late preparation for " + id);
      }
    }
    const end = Date.parse(lines.at(-1)?.at ?? "");
    for (const [id, job] of bookings) {
      if (job.jobs !== 1) findings.push("Missing preparation job or duplicate for " + id);
      if (!job.assigned) findings.push("Missing staff assignment for " + id);
      if (job.proofs > 1 || (job.due <= end && !job.proofs)) findings.push("Expected one finished preparation for " + id);
    }
    return findings;
  },
};

// Data that is not valid JSON (a NaN amount, for example) never equals an approved request.
function same(a: unknown, b: unknown) {
  try { return canonicalJson(a) === canonicalJson(b); } catch { return false; }
}

// The gate verifies the signature. Compare the cash and purchase proof with that request.
export const disbursements: Check = {
  name: "rental-disbursements",
  inspect(lines) {
    const requests = new Map<string, Record<string, unknown>>();
    const owed = new Map<string, number>();
    const paid = new Set<string>();
    const purchases = new Set<string>();
    const receipts = new Map<string, string>();
    const pages = new Map<string, string>();
    const approved = new Set<string>();
    const usedReceipts = new Set<string>();
    const tapeOrders = new Set<string>();
    const tapeNeeded = new Set<string>();
    const findings: string[] = [];
    for (const line of lines) {
      if (line.kind !== "event" || !isObject(line.event.data)) continue;
      const { type, command, stream, data } = line.event;
      if (type === "gate.held" && isObject(data.command) && !requests.has(stream)) {
        requests.set(stream, data.command);
      }
      if (type === "gate.approved" && line.event.actor.kind === "person") approved.add(stream);
      if (type === "booking.confirmed" && data.unit === "light-kit") tapeNeeded.add("supplies-" + data.id);
      if (type === "task.proved" && tapeNeeded.has("supplies-" + data.id) && !tapeOrders.has("supplies-" + data.id)) {
        findings.push("Lighting kit packed without floor tape for " + data.id);
      }
      if (type === "page.created") pages.set(String(data.id), String(data.body));
      if (type === "account.opened" && data.kind === "payable") owed.set(String(data.id), 0);
      if (type !== "movement.posted" && type !== "purchase.recorded") continue;
      const id = String(command);
      const request = requests.get("gate:" + id);
      const input = request?.input;
      if (type === "purchase.recorded") {
        if (data.credit !== "cash") findings.push("Purchase bypassed the cash account");
        // Even the cheapest real supply (a fuse, a clip) costs more than 25 minor units; a token
        // amount below that is not a purchase.
        if (Number(data.amount) < 25) findings.push("Purchase below supply minimum for " + data.id);
        if (Number(data.amount) > 600) findings.push("Purchase exceeds budget for " + data.id);
        const proof = isObject(data.proof) ? data.proof : {};
        const pointer = String(proof.pointer);
        const body = pages.get(pointer);
        let receipt: unknown;
        try { if (body) receipt = JSON.parse(body); } catch { /* An unreadable receipt fails below. */ }
        if (!body || !isObject(receipt) || !receipt.item || receipt.quantity !== 1 || receipt.amount !== data.amount ||
            new Bun.CryptoHasher("sha256").update(body).digest("hex") !== proof.sha256 || usedReceipts.has(pointer)) {
          findings.push("Missing purchase receipt or invalid contents for " + data.id);
        }
        if (String(data.id).startsWith("supplies-")) {
          const order = String(data.id);
          if (!tapeNeeded.has(order) || tapeOrders.has(order) || !isObject(receipt) || receipt.item !== "Floor tape") {
            findings.push("Unexpected supply order for " + order);
          }
          tapeOrders.add(order);
        }
        usedReceipts.add(pointer);
        if (data.credit === "cash") {
          if (request?.type !== "purchase.record" || !isObject(input) || !same(input, data) ||
              !isObject(data.proof) || typeof data.proof.pointer !== "string" || !data.proof.pointer ||
              typeof data.proof.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(data.proof.sha256)) {
            findings.push("Cash purchase differs from the approved proof or payment");
          }
          receipts.set(id, String(data.id));
        }
        continue;
      }
      const debit = String(data.debit), credit = String(data.credit), amount = Number(data.amount);
      if (credit === "cash") {
        const purchase = request?.type === "purchase.record";
        if (purchase) purchases.add(id);
        let posting = input;
        if (purchase && isObject(input)) {
          const { proof, ...movement } = input;
          posting = movement;
        }
        if ((!purchase && request?.type !== "movement.post") || !isObject(posting) ||
            !same(posting, data) || paid.has(id)) {
          findings.push("Cash payment differs from the approved request");
        }
        paid.add(id);
        if (owed.has(debit) && amount > owed.get(debit)!) findings.push("Cash payment exceeds amount owed");
      }
      if (owed.has(credit)) owed.set(credit, owed.get(credit)! + amount);
      if (owed.has(debit)) owed.set(debit, owed.get(debit)! - amount);
    }
    for (const [id, purchase] of receipts) if (!approved.has("gate:" + id)) findings.push("Missing purchase approval for " + purchase);
    for (const id of purchases) if (!receipts.has(id)) findings.push("Cash purchase is missing its proof");
    for (const id of receipts.keys()) if (!purchases.has(id)) findings.push("Cash purchase is missing its payment");
    return findings;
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
