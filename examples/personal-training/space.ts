import { crm, discussion, erp, knowledge, work } from "@singularity/modules";
import { hours, studio, terms } from "./studio";

export default {
  modules: [crm, discussion, erp, work, knowledge, studio],
  settings: { hours, terms },
  roles: {
    coach: ["session.confirm", "session.decline", "session.close", "session.move"],
    client: ["session.move", "session.cancel", "conversation.record"],
  },
  intents: [{ id: "training", owner: "owner", goal: "Deliver the sessions clients paid for",
    why: "Each advance buys time with a coach", check: "Reconcile credits, attendance and cash",
    whatWouldChange: "Package terms or coaching hours change" }],
};

