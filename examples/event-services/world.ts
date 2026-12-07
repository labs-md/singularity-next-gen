import { actor, world } from "@singularity/sim";
import { isObject } from "@singularity/kernel";
import space from "./space";
import { bank, crew, customers, inbox, owner, steward } from "./actors";
import { bookingRules, disbursements, money, scoreboard } from "./reference";
import { rentalMeasurements } from "./measurements";
import { faultCoverage } from "./fault-coverage";
export { scenarios } from "./scenarios";

export default world({
  name: "event-services", userspace: space.modules, calendar: { start: "2027-01-04" },
  people: { owner: "owner" }, actors: [customers, owner, inbox, bank, steward, actor("quote-worker", { kind: "agent", principal: "owner" }), crew, actor("relief")],
  observations: ["rental.requests", "erp.ledger"].map(operation => ({ operation, input: {} })),
  faults: { duplicateMessage: 0.1, lateApproval: 0.1, workerSilent: 0.05, wrongAmount: 0.05,
    agentOverreach: 0.05, workerWrong: 0.05 },
  milestones: { inquiry: "inquiry.received", quote: "quote.sent", approval: "gate.approved", booking: "booking.confirmed",
    job: "task.proved", payment: "deposit.matched", purchase: "purchase.recorded" },
  measurements: rentalMeasurements,
  coverage: {
    ...faultCoverage,
    "booking.confirmed": l => l.kind === "event" && l.event.type === "booking.confirmed",
    "assignment.declined": l => l.kind === "event" && l.event.type === "assignment.rejected",
    "approval.stale-refused": l => l.kind === "event" && l.event.type === "gate.refused" &&
      isObject(l.event.data) && l.event.data.code === "stale",
    "payment.wrong-reference": l => l.kind === "result" && l.operation === "payment.match" &&
      isObject(l.output) && l.output.message === "No receipt for this quote reference.",
  },
  invariants: [bookingRules, disbursements, money, scoreboard],
  borders: ["quote.send", "booking.confirm",
    ...["movement.post", "purchase.record"].map(operation => ({
      operation, when: (input: unknown) => isObject(input) && input.credit === "cash",
    })),
  ],
});
