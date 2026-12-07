import { isObject } from "@singularity/kernel";
import type { Line } from "./trace";

function totals() {
  return { shadowCases: 0, shadowMatches: 0, inquiries: 0, responses: 0, responseMinutes: 0, bookings: 0, approvals: 0,
    otherOwnerActions: 0, owedMinorUnits: 0, overdueMinorUnits: 0, waitingHolds: 0 };
}
export type Totals = ReturnType<typeof totals>;

// Pool numerators and denominators across independent runs before computing rates.
export function measurements(rows: readonly Totals[]) {
  const sum = totals();
  for (const row of rows) {
    for (const key of Object.keys(sum) as (keyof Totals)[]) sum[key] += row[key];
  }
  return { ...sum, workerAgreement: sum.shadowCases ? sum.shadowMatches / sum.shadowCases : null, meanFirstResponseMinutes: sum.responses ? sum.responseMinutes / sum.responses : null,
    conversion: sum.inquiries ? sum.bookings / sum.inquiries : null,
    estimatedOwnerMinutes: sum.approvals + 2 * sum.otherOwnerActions };
}

export function measure(lines: readonly Line[], owner: string) {
  const sum = totals();
  const inquiries = new Map<string, number>();
  const answered = new Set<string>();
  const booked = new Set<string>();
  const holds = new Set<string>();
  const balances = new Map<string, number>();
  const dates = new Map<string, string>();
  for (const l of lines) {
    // Count each personal command attempt, including setup and refusals. Exclude reads.
    // Budget one minute per approval attempt and two per other command.
    if (l.kind === "action" && l.caller.actor.kind === "person" && l.caller.actor.id === owner &&
        isObject(l.input) && "expects" in l.input && "intent" in l.input) {
      if (l.operation === "gate.approve") sum.approvals++;
      else sum.otherOwnerActions++;
    }
    if (l.kind !== "event" || !isObject(l.event.data)) continue;
    const { type, stream, data } = l.event;
    if (type === "shadow.proposed") sum.shadowCases++;
    if (type === "shadow.compared" && data.matched === true) sum.shadowMatches++;
    const id = String(data.id);
    // A hold waits until its own stream records a terminal decision.
    if (type === "gate.held") holds.add(stream);
    if (["gate.approved", "gate.refused", "gate.expired"].includes(type)) holds.delete(stream);
    if (type === "inquiry.received" && !inquiries.has(id)) inquiries.set(id, Date.parse(l.at));
    if (type === "inquiry.received" || type === "inquiry.rescheduled") dates.set("due:" + id, String(data.date));
    // First external quote per received inquiry. Unanswered inquiries have no response time.
    if (type === "quote.sent" && inquiries.has(id) && !answered.has(id)) {
      sum.responseMinutes += (Date.parse(l.at) - inquiries.get(id)!) / 60_000;
      answered.add(id);
    }
    // Conversion counts each received inquiry with a confirmed booking once.
    if (type === "booking.confirmed" && inquiries.has(id)) booked.add(id);
    if (type === "account.opened" && data.kind === "receivable") balances.set(id, 0);
    if (type === "movement.posted" && typeof data.amount === "number") {
      const debit = String(data.debit), credit = String(data.credit);
      if (balances.has(debit)) balances.set(debit, balances.get(debit)! + data.amount);
      if (balances.has(credit)) balances.set(credit, balances.get(credit)! - data.amount);
    }
  }
  // Outstanding receivable balances are in minor units. Rental balances fall overdue
  // after the UTC service day. Accounts without a known due date contribute only to owed.
  const lastDay = lines.at(-1)?.at.slice(0, 10);
  for (const [account, balance] of balances) {
    sum.owedMinorUnits += balance;
    const due = dates.get(account);
    if (lastDay && due && due < lastDay) sum.overdueMinorUnits += balance;
  }
  return measurements([{ ...sum, inquiries: inquiries.size, responses: answered.size,
    bookings: booked.size, waitingHolds: holds.size }]);
}
