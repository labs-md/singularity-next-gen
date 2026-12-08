import { defineModule, rebuild, type Projection } from "@singularity/kernel";
import { erp, work } from "@singularity/modules";
import { object, record, string } from "../../packages/modules/schema";

export const prices = new Map([["light-kit", 2400], ["sound-kit", 3600], ["stand-kit", 1800]]);
const number = { type: "number" } as const;
const inquiry = object({ id: string, unit: string, date: string, customer: string });
const incoming = object({ ...inquiry.properties, text: string });
const quote = object({ id: string, amount: number });
const byId = object({ id: string });
const change = object({ id: string, date: string });
const receipt = object({ id: string, movement: string });
interface Request {
  id: string; unit: string; date: string; customer: string;
  amount?: number; sent?: boolean; deposit?: string; balance?: string; booked?: boolean;
}
const requests: Projection<Map<string, Request>> = {
  init: () => new Map(),
  apply(state, event) {
    const data = event.data as Request & { movement: string };
    if (event.type === "inquiry.received") return new Map(state).set(data.id, data);
    const current = state.get(data.id);
    if (!current) return state;
    let changes: Partial<Request>;
    switch (event.type) {
      case "inquiry.rescheduled": {
        const { amount, ...open } = current;
        return new Map(state).set(data.id, { ...open, date: data.date });
      }
      case "quote.prepared": changes = { amount: data.amount }; break;
      case "quote.sent": changes = { sent: true }; break;
      case "deposit.matched": changes = { deposit: data.movement }; break;
      case "balance.matched": changes = { balance: data.movement }; break;
      case "booking.confirmed": changes = { booked: true }; break;
      default: return state;
    }
    return new Map(state).set(data.id, { ...current, ...changes });
  },
};
function validDay(day: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && new Date(day).toJSON()?.slice(0, 10) === day;
}

export const rental = defineModule({
  name: "rental",
  events: {
    "inquiry.received": { v: 1, schema: incoming }, "inquiry.rescheduled": { v: 1, schema: change },
    "quote.prepared": { v: 1, schema: quote }, "quote.sent": { v: 1, schema: object({ ...inquiry.properties, amount: number }) },
    "deposit.matched": { v: 1, schema: receipt }, "balance.matched": { v: 1, schema: receipt },
    "booking.confirmed": { v: 1, schema: inquiry },
  },
  projections: { requests, movements: erp.projections.movements, deposits: erp.projections.requests },

  commands: {
    "inquiry.receive": { schema: incoming, decide({ requests }, { input }) {
      if (!input.text.trim() || !input.id.trim() || !input.customer.trim() || requests.has(input.id) ||
          !prices.has(input.unit) || !validDay(input.date)) return { refusal: "Invalid or duplicate inquiry." };
      return record("inquiry.received", "inquiry:" + input.id, input);
    } },
    "inquiry.reschedule": { schema: change, decide({ requests }, { input }) {
      const request = requests.get(input.id);
      if (!request || request.sent || !validDay(input.date)) return { refusal: "Expected an open inquiry and a valid date." };
      return record("inquiry.rescheduled", "inquiry:" + input.id, input);
    } },
    "quote.prepare": { schema: { ...quote, optional: ["amount"] }, decide({ requests }, { input }) {
      const request = requests.get(input.id);
      if (!request || request.sent) return { refusal: "Expected an open inquiry." };
      const amount = prices.get(request.unit)!;
      if (input.amount !== undefined && input.amount !== amount) return { refusal: "Proposed amount differs from the price list." };
      return record("quote.prepared", "quote:" + input.id, { id: input.id, amount });
    } },
    "quote.send": { schema: { ...quote, optional: ["amount"] }, border: true, decide({ requests }, { input, expects }) {
      const request = requests.get(input.id);
      if (!request?.amount || request.sent || !expects["inquiry:" + input.id]) return { refusal: "Expected a current prepared quote." };
      if (input.amount !== undefined && input.amount !== request.amount) return { refusal: "Quote differs from prepared amount." };
      const { id, unit, date, customer, amount } = request;
      return record("quote.sent", "quote:" + id, { id, unit, date, customer, amount });
    } },
    "payment.match": { schema: receipt, decide({ requests, movements }, { input }) {
      const request = requests.get(input.id);
      const payment = movements.get(input.movement);
      if (!request?.sent || !request.amount || !payment || payment.credit !== "due:" + input.id ||
          payment.debit !== "cash") return { refusal: "No receipt for this quote reference." };
      if (payment.amount !== request.amount / 2 || request.balance || request.deposit === input.movement ||
          (request.deposit && !request.booked)) return { refusal: "Unexpected installment." };
      return record(request.deposit ? "balance.matched" : "deposit.matched", "payment:" + input.id, input);
    } },
    "deposit.matchrequest": { schema: byId, decide({ requests, deposits }, { input }) {
      const deposit = deposits.get(input.id);
      const quote = deposit && requests.get(deposit.reference);
      if (!deposit || deposit.remaining || !quote?.sent || quote.deposit || quote.customer !== deposit.party ||
          deposit.receivable !== "due:" + quote.id || deposit.amount * 2 !== quote.amount) {
        return { refusal: "Expected the settled deposit for this quote." };
      }
      return record("deposit.matched", "payment:" + quote.id, { id: quote.id, movement: "payment-request:" + deposit.id });
    } },
    "booking.confirm": { schema: byId, border: true, decide({ requests }, { input }) {
      const request = requests.get(input.id);
      if (!request?.deposit) return { refusal: "A matched deposit is required." };
      if ([...requests.values()].some(r => r.booked && r.date === request.date && r.unit === request.unit)) {
        return { refusal: "Equipment is already booked for this day." };
      }
      const { id, customer, unit, date } = request;
      return record("booking.confirmed", "booking:" + id, { id, customer, unit, date });
    } },
  },
});

rental.queries.delete("rental.deposits");

// Staff need the date and equipment for their own open assignments, including after a fork.
rental.queries.set("rental.shifts", {
  permission: "rental.shifts", schema: object({}), outputSchema: { type: "array", items: { type: "object" } },
  run(space, _, actor) {
    const bookings = rebuild(space, requests);
    const shifts = [];
    for (const assignment of rebuild(space, work.projections.assignments).values()) {
      if (assignment.assignee !== actor.id || !["proposed", "confirmed", "started"].includes(assignment.state)) continue;
      const booking = bookings.get(assignment.task);
      if (booking?.booked) shifts.push({ assignment: assignment.id, state: assignment.state,
        id: booking.id, date: booking.date, unit: booking.unit });
    }
    return shifts;
  },
});
