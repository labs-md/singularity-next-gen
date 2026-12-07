import { actor, world } from "@singularity/sim";
import space from "./space";
import { bank, customers, inbox, owner, steward } from "./actors";
import { bookingRules, borders, money, scoreboard } from "./reference";
export { scenarios } from "./scenarios";

export default world({
  name: "event-services", userspace: space.modules, calendar: { start: "2027-01-04" },
  people: { owner: "owner" }, actors: [customers, owner, inbox, bank, steward, actor("crew"), actor("relief")],
  observations: ["rental.requests", "erp.ledger"].map(operation => ({ operation, input: {} })),
  invariants: [bookingRules, borders, money, scoreboard],
  // From the reference: these always cross a border. Cash payments depend on the account, so the
  // `borders` invariant above checks those.
  borders: ["quote.send", "booking.confirm"],
});
