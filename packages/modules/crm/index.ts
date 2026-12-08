import { defineModule, isObject, kernelRecords, type Projection } from "@singularity/kernel";
import { object, record, string } from "../schema";
import { entries } from "../entries";

const party = object({ id: string, name: string, kind: { type: "enum", values: ["person", "organization"] } });
const conversation = object({ id: string, party: string });
const message = object({ id: string, text: string, values: { type: "json" } });
const deal = object({ id: string, party: string, stage: string });
const stage = object({ id: string, stage: string });

interface Message {
  text: string;
  values: Record<string, unknown>;
}
interface Conversation {
  id: string;
  party: string;
  messages: Message[];
}
interface Deal {
  id: string;
  party: string;
  stage: string;
}
const parties = entries<{ id: string; name: string; kind: "person" | "organization" }>("party.created");
const conversations: Projection<Map<string, Conversation>> = {
  outputSchema: { type: "object", additionalProperties: { type: "object" } },
  init: () => new Map(),
  apply(state, event) {
    if (event.type === "conversation.opened") {
      const data = event.data as { id: string; party: string };
      return new Map(state).set(data.id, { ...data, messages: [] });
    }
    if (event.type === "conversation.recorded" || event.type === "contact.received" || event.type === "contact.replied") {
      const { id, text, values } = event.data as Message & { id: string };
      const current = state.get(id)!;
      return new Map(state).set(id, { ...current, messages: [...current.messages, { text, values: values ?? {} }] });
    }
    return state;
  },
};
const createdDeals = entries<Deal>("deal.opened");
const deals: Projection<Map<string, Deal>> = {
  ...createdDeals,
  apply(state, event) {
    if (event.type !== "deal.staged") return createdDeals.apply(state, event);
    const { id, stage } = event.data as Pick<Deal, "id" | "stage">;
    return new Map(state).set(id, { ...state.get(id)!, stage });
  },
};

// The standard pipeline. Won and lost are final. A userspace with a different sales process uses its own module.
export const dealStages = ["lead", "qualified", "proposal", "won", "lost"] as const;
export type DealStage = (typeof dealStages)[number];
const nextStages: Record<DealStage, readonly DealStage[]> = {
  lead: ["qualified", "lost"], qualified: ["proposal", "lost"], proposal: ["won", "lost", "qualified"], won: [], lost: [],
};

export const crm = defineModule({
  name: "crm",
  projections: { parties, conversations, deals },
  events: {
    "party.created": { v: 1, schema: party },
    "conversation.opened": { v: 1, schema: conversation },
    "conversation.recorded": { v: 1, schema: message },
    "deal.opened": { v: 1, schema: deal },
    "deal.staged": { v: 1, schema: stage },
  },
  commands: {
    "party.create": { schema: party, decide({ parties }, { input }) {
      if (!input.id.trim() || parties.has(input.id)) return { refusal: "Expected a new party id." };
      if (!input.name.trim()) return { refusal: "Expected a party name." };
      return record("party.created", "party:" + input.id, input);
    } },
    "conversation.open": { schema: conversation, decide({ parties, conversations }, { input }) {
      if (!parties.has(input.party)) return { refusal: "Unknown party." };
      if (!input.id.trim() || conversations.has(input.id)) return { refusal: "Expected a new conversation id." };
      return record("conversation.opened", "conversation:" + input.id, input);
    } },
    "conversation.record": { schema: message, decide({ conversations }, { input }) {
      if (!conversations.has(input.id)) return { refusal: "Unknown conversation." };
      if (!input.text.trim() || !isObject(input.values)) return { refusal: "Expected text and declared values." };
      return record("conversation.recorded", "conversation:" + input.id, input);
    } },
    "deal.open": { schema: deal, decide({ parties, deals }, { input }) {
      if (!parties.has(input.party)) return { refusal: "Unknown party." };
      if (!input.id.trim() || deals.has(input.id)) return { refusal: "Expected a new deal id." };
      if (input.stage !== "lead") return { refusal: "A deal opens as a lead." };
      return record("deal.opened", "deal:" + input.id, input);
    } },
    "deal.stage": { schema: stage, decide({ deals }, { input }) {
      const current = deals.get(input.id);
      if (!current) return { refusal: "Unknown deal." };
      if (!nextStages[current.stage as DealStage]?.includes(input.stage as DealStage)) {
        return { refusal: "A deal cannot move from " + current.stage + " to " + input.stage + "." };
      }
      return record("deal.staged", "deal:" + input.id, input);
    } },
  },
});

const conversationView = crm.queries.get("crm.conversations")!;
crm.queries.set("crm.conversations", { ...conversationView, run(space, input, actor, principal) {
  const rows = conversationView.run(space, input, actor, principal) as Map<string, Conversation>;
  if (actor.kind === "agent") return new Map([...rows].map(([id, row]) => [id, { id, party: row.party }]));
  const records = kernelRecords(space);
  const allowed = actor.kind === "person" ? records.personPermits(actor.id, "contact.conversation")
    : principal !== null && records.delegationPermits(actor.id, principal, "contact.conversation");
  if (allowed) return rows;
  const contactIds = new Set(space.eventsOfType("contact.received").map(e => (e.data as { id: string }).id));
  return new Map([...rows].map(([id, row]) => [id, contactIds.has(id) ? { id, party: row.party } : row]));
} });
