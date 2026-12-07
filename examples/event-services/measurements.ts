import { isObject } from "@singularity/kernel";
import { defineMeasurements, type Line } from "@singularity/sim";

function count(lines: readonly Line[]) {
  const sum = { responseMinutes: 0, invalidResponses: 0, owedMinorUnits: 0, overdueMinorUnits: 0, overpaidMinorUnits: 0 };
  const inquiries = new Map<string, number>();
  const answered = new Set<string>();
  const booked = new Set<string>();
  const balances = new Map<string, number>();
  const dates = new Map<string, string>();
  for (const l of lines) {
    if (l.kind !== "event" || !isObject(l.event.data)) continue;
    const { type, data } = l.event;
    const id = String(data.id);
    if (type === "inquiry.received" && !inquiries.has(id)) inquiries.set(id, Date.parse(l.at));
    if (type === "inquiry.received" || type === "inquiry.rescheduled") dates.set("due:" + id, String(data.date));
    // First external quote per received inquiry. Unanswered inquiries have no response time.
    if (type === "quote.sent" && !answered.has(id)) {
      const received = inquiries.get(id);
      const minutes = received === undefined ? NaN : (Date.parse(l.at) - received) / 60_000;
      if (!(minutes >= 0)) {
        sum.invalidResponses++;
        continue;
      }
      sum.responseMinutes += minutes;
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
    if (balance < 0) {
      sum.overpaidMinorUnits -= balance;
      continue;
    }
    sum.owedMinorUnits += balance;
    const due = dates.get(account);
    if (lastDay && due && due < lastDay) sum.overdueMinorUnits += balance;
  }
  return { ...sum, inquiries: inquiries.size, responses: answered.size, bookings: booked.size };
}

export const rentalMeasurements = defineMeasurements([
  "responseMinutes", "invalidResponses", "owedMinorUnits", "overdueMinorUnits", "overpaidMinorUnits",
  "inquiries", "responses", "bookings",
], count, {
  meanFirstResponseMinutes: ["responseMinutes", "responses"],
  conversion: ["bookings", "inquiries"],
});
