import { isObject } from "@singularity/kernel";
import { world } from "@singularity/sim";
import { bank, bookkeeper, clients, coaches, owner, steward } from "./actors";
import { studioMeasurements } from "./measurements";
import { cash, promises, scoreboard } from "./reference";
import space from "./space";
export { scenarios } from "./scenarios";

export default world({
  name: "personal-training", calendar: { start: "2027-01-04" }, people: { owner: "owner" },
  userspace: space.modules, actors: [owner, coaches, clients, steward, bank, bookkeeper],
  borders: [{ operation: "movement.post", when: input => isObject(input) && input.credit === "cash" }],
  observations: ["studio.sessions", "studio.credits", "erp.ledger"].map(operation => ({ operation, input: {} })),
  faults: { lateMessage: 0.15, wrongReference: 0.1, staffDeclines: 0.12, factChanges: 0.25, doubleBooking: 0.25 },
  milestones: { payment: "movement.posted", package: "package.matched", booking: "session.booked",
    confirmation: "session.confirmed", completion: "session.closed", charge: "session.charged" },
  invariants: [scoreboard, promises, cash], measurements: studioMeasurements,
  coverage: {
    "desk.budget-exhausted": l => l.kind === "result" && l.caller.actor.id === "desk-worker" && isObject(l.output) && l.output.code === "budget_exhausted",
    "slot.conflict": l => l.kind === "result" && isObject(l.output) && l.output.message === "Coach slot taken.",
    "coach.declined": l => l.kind === "event" && l.event.type === "session.declined",
    "payment.unfunded-booking": l => l.kind === "result" && isObject(l.output) && l.output.message === "No available package credit.",
    "payment.unmatched": l => l.kind === "result" && l.operation === "package.match" && isObject(l.output) && l.output.message === "No unused receipt for this client and package.",
    "client.changed-time": l => l.kind === "event" && l.event.type === "session.moved" && l.event.actor.id.startsWith("client-"),
  },
});

