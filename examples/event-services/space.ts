import { contact, crm, discussion, erp, knowledge, work } from "@singularity/modules";
import { prices, rental } from "./rental";

export default {
  modules: [contact, crm, discussion, erp, work, knowledge, rental],
  settings: { prices },
  roles: {
    owner: ["*"],
    sales: ["quote.prepare", "quote.send"],
    staff: ["rental.shifts", "assignment.confirm", "assignment.reject", "assignment.start", "assignment.complete"],
  },
  intents: [
    { id: "reply", goal: "Answer every inquiry within one business hour", why: "Customers need time to plan",
      check: "Compare inquiry and first reply times", whatWouldChange: "Customers request a different window" },
    { id: "capacity", goal: "Promise a unit only once per day", why: "Each event needs working equipment",
      check: "Count confirmations by unit and day", whatWouldChange: "The fleet changes" },
    { id: "accounts", goal: "Collect a deposit before confirming", why: "Cover preparation costs",
      check: "Match deposits to confirmed jobs", whatWouldChange: "Payment terms change" },
  ].map(intent => ({ ...intent, owner: "owner" })),
};
