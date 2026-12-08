import { defineModule, isObject, rebuild, type Space } from "@singularity/kernel";
import { contact, erp } from "@singularity/modules";
import { object, string, record } from "../../../packages/modules/schema";
import { customerTurn } from "../../../packages/sim/persona";
import { contactMetrics, verdicts } from "../contact-score";
import { personas } from "../personas";

const empty = object({});
const chat = object({ customer: string, text: string });
export const sandbox = defineModule({
  name: "sandbox",
  projections: {},
  events: {
    "sandbox.arrived": { v: 1, schema: empty },
    "sandbox.written": { v: 1, schema: chat },
    "sandbox.resetrequested": { v: 1, schema: empty },
  },
  commands: {
    "sandbox.arrive": { schema: empty, decide: () => record("sandbox.arrived", "sandbox:arrivals", {}) },
    "sandbox.write": {
      schema: chat,
      decide(_, { input, actor }) {
        if (!input.customer.trim() || input.customer.length > 64 || !input.text.trim() || input.text.length > 4000)
          return { refusal: "Enter a customer name and message." };
        return record("sandbox.written", "sandbox:chat:" + actor.id, input);
      },
    },
    "sandbox.reset": { schema: empty, decide: () => record("sandbox.resetrequested", "sandbox:reset", {}) },
  },
});

export function visitor(index: number) {
  // Walk all 100 before repeating, interleaving the different expected paths.
  const persona = personas[(index * 37) % personas.length];
  return { persona, sender: persona.id + "/" + (1 + Math.floor(index / personas.length)) };
}

export function overview(space: Space) {
  const rows = rebuild(space, contact.projections.conversations);
  const policy = rebuild(space, contact.projections.policy)!;
  const requests = [...rebuild(space, erp.projections.requests).values()];
  const outcomes = new Map<string, string>();
  for (const e of space.eventsOfType("payment.failed"))
    outcomes.set((e.data as { request: string }).request, "Declined");
  for (const e of space.eventsOfType("payment.unmatched"))
    outcomes.set((e.data as { request: string }).request, "Needs review");
  const history = space.read();
  const bySender = new Map(
    space.eventsOfType("sandbox.arrived").map((_, index) => {
      const { persona, sender } = visitor(index);
      return [sender, persona];
    }),
  );
  const lines = history.map((event) => ({ kind: "event" as const, event, at: event.at }));
  const deliveries = new Map<number, string>();
  for (const e of history) {
    if (isObject(e.data) && typeof e.data.reply === "number" && typeof e.data.status === "string")
      deliveries.set(e.data.reply, e.data.status);
  }
  const day = space.now().toISOString().slice(0, 10);
  const daily = {
    conversations: 0,
    solved: 0,
    reasons: {} as Record<string, number>,
    qualityHolds: 0,
    firstResponseMs: 0,
    responses: 0,
    verdicts: {} as Record<string, string>,
  };
  for (const e of history.filter((e) => e.at.startsWith(day))) {
    if (e.type === "contact.escalated") {
      const { reason } = e.data as { reason: string };
      daily.reasons[reason] = (daily.reasons[reason] ?? 0) + 1;
    }
    if (e.type === "contact.holdset" && (e.data as { held: boolean }).held) daily.qualityHolds++;
  }
  const conversations = [...rows.values()].reverse().map((row) => {
    const events = space.read({ stream: "contact:" + row.id });
    const replies = events.filter((e) => e.type === "contact.replied");
    let reply = 0;
    const first = row.messages[0].at as string;
    if (first.startsWith(day)) {
      daily.conversations++;
      if (row.state === "resolved" && !row.escalations.length) daily.solved++;
      if (replies.length) {
        daily.responses++;
        daily.firstResponseMs += Date.parse(replies[0].at) - Date.parse(first);
      }
      const p = bySender.get(row.sender ?? "");
      if (p && (row.state === "resolved" || row.escalations.length)) {
        const declarations = new Map<string, { asked: boolean; turn: number }>();
        for (let turn = 1; turn <= p.patience; turn++)
          for (const m of customerTurn(p, turn, "question", () => 0.25))
            declarations.set(row.sender + ":" + m.message, { asked: m.asked, turn });
        const end = events.find((e) => e.type === "contact.escalated" || e.type === "contact.resolved")?.seq;
        const counts = contactMetrics({ ...p, id: row.id }, undefined, declarations).count(
          end ? lines.filter((l) => l.event.seq <= end) : lines,
        );
        daily.verdicts[row.sender!] = verdicts.find((v) => counts[v])!;
      }
    }
    return {
      ...row,
      deadline: (row.pendingSince ?? row.waitingSince) + policy.handoverMs,
      payments: requests
        .filter((r) => r.party === row.customer)
        .map((r) => ({ ...r, status: r.remaining ? (outcomes.get(r.id) ?? "Open") : "Paid" })),
      messages: row.messages.map((m) =>
        m.direction === "out" ? { ...m, delivery: deliveries.get(replies[reply++]?.seq) } : m,
      ),
    };
  });
  if (daily.responses) daily.firstResponseMs /= daily.responses;
  return { conversations, daily };
}
sandbox.queries.set("sandbox.overview", {
  permission: "sandbox.overview",
  schema: empty,
  outputSchema: {},
  refuseAgents: true,
  run: overview,
});
