import { defineModule, isObject, type Event, type Space, type Command } from "@singularity/kernel";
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

function emptyIndex() {
  return {
    paymentsByParty: new Map<string, string[]>(),
    checkouts: new Map<string, string>(),
    handover: new Set<string>(),
    byDay: new Map<string, Set<string>>(),
    held: new Map<string, { command: Command; spaceId: string; display?: { text: string } }>(),
    head: 0,
    arrivals: 0,
    lastArrival: 0,
    active: new Map<string, { index: number; id: string }>(),
    visitors: new Map<string, { index: number; id: string }>(),
    guests: new Set<string>(),
    bySender: new Map<string, string>(),
    rows: contact.projections.conversations.init(),
    policy: contact.projections.policy.init(),
    holds: contact.projections.holds.init(),
    currency: "",
    requests: erp.projections.requests.init(),
    outcomes: new Map<string, string>(),
    config: [] as Event[],
    events: new Map<string, Event[]>(),
    days: new Map<string, Event[]>(),
    deliveries: new Map<number, string>(),
    scores: new Map<string, { verdict: string; kept: number }>(),
  };
}
const indexes = new WeakMap<Space, ReturnType<typeof emptyIndex>>();
export function deskIndex(space: Space) {
  let index = indexes.get(space);
  if (!index) {
    index = emptyIndex();
    indexes.set(space, index);
  }
  if (index.head === space.head()) return index;
  for (const raw of space.read({ afterSeq: index.head })) {
    const e = { ...raw, ...space.catalog.latest(raw.type, raw.v, raw.data) };
    index.head = e.seq;
    index.policy = contact.projections.policy.apply(index.policy, e);
    index.holds = contact.projections.holds.apply(index.holds, e);
    index.currency = erp.projections.currency.apply(index.currency, e);
    index.requests = erp.projections.requests.apply(index.requests, e);
    index.rows = contact.projections.conversations.apply(index.rows, e);
    const data = isObject(e.data) ? e.data : {};
    if (e.type === "gate.held")
      index.held.set(e.stream, {
        ...(e.data as { command: Command; display?: { text: string } }),
        spaceId: space.id,
      });
    else if (e.stream.startsWith("gate:")) index.held.delete(e.stream);
    if (e.type === "sandbox.arrived") {
      const i = index.arrivals++,
        sender = visitor(i).sender,
        arrival = { index: i, id: e.id };
      index.visitors.set(sender, arrival);
      index.active.set(sender, arrival);
      index.lastArrival = Date.parse(e.at);
    }
    if (e.type === "contact.configured" || e.type.startsWith("page.")) index.config.push(raw);
    if (e.type === "contact.escalated" || e.type === "contact.holdset") {
      const day = e.at.slice(0, 10),
        events = index.days.get(day) ?? [];
      events.push(raw);
      index.days.set(day, events);
    }
    if (typeof data.reply === "number" && typeof data.status === "string")
      index.deliveries.set(data.reply, data.status);
    if (e.type === "payment.requested") {
      const party = String(data.party),
        ids = index.paymentsByParty.get(party) ?? [];
      ids.push(String(data.id));
      index.paymentsByParty.set(party, ids);
    }
    if (e.type === "payment.linked") index.checkouts.set(new URL(String(data.url)).pathname, String(data.id));
    if (e.type === "payment.failed" || e.type === "payment.unmatched")
      index.outcomes.set(String(data.request), e.type === "payment.failed" ? "Declined" : "Needs review");
    if (
      typeof data.id !== "string" ||
      !(e.stream === "contact:" + data.id || ["quote.sent", "booking.confirmed"].includes(e.type))
    )
      continue;
    const events = index.events.get(data.id) ?? [];
    events.push(raw);
    index.events.set(data.id, events);
    const row = index.rows.get(data.id);
    if (!row?.sender) continue;
    if (!index.bySender.has(row.sender)) {
      const day = String(row.messages[0].at).slice(0, 10);
      const group = index.byDay.get(day) ?? new Set();
      group.add(row.id);
      index.byDay.set(day, group);
    }
    if (row.state === "with_person") index.handover.add(row.id);
    else index.handover.delete(row.id);
    index.bySender.set(row.sender, row.id);
    const arrival = index.visitors.get(row.sender);
    if (arrival) {
      if (row.state === "resolved" || (row.state === "with_person" && !row.holder))
        index.active.delete(row.sender);
      else index.active.set(row.sender, arrival);
    } else if (row.state === "waiting") index.guests.add(row.id);
    else index.guests.delete(row.id);
  }
  return index;
}
export function overview(space: Space, view = "all", id = "") {
  const index = deskIndex(space);
  const { rows, policy, deliveries, outcomes } = index;

  const day = space.now().toISOString().slice(0, 10);
  const totals: Record<string, number> = Object.fromEntries([...verdicts, "kept"].map((v) => [v, 0]));
  const daily = {
    totals,
    conversations: 0,
    solved: 0,
    reasons: {} as Record<string, number>,
    qualityHolds: 0,
    firstResponseMs: 0,
    responses: 0,
    verdicts: {} as Record<string, string>,
  };
  for (const e of (view === "score" ? index.days.get(day) : []) ?? []) {
    if (e.type === "contact.escalated") {
      const { reason } = e.data as { reason: string };
      daily.reasons[reason] = (daily.reasons[reason] ?? 0) + 1;
    }
    if (e.type === "contact.holdset" && (e.data as { held: boolean }).held) daily.qualityHolds++;
  }
  let ids: Iterable<string> = [];
  switch (view) {
    case "inbox":
      ids = index.handover;
      break;
    case "score":
      ids = index.byDay.get(day) ?? [];
      break;
    case "conversation":
      ids = [id];
      break;
    case "customer":
      ids = [index.bySender.get("Guest · " + id) ?? ""];
      break;
    case "all":
      ids = rows.keys();
      break;
  }
  const conversations = Array.from(ids)
    .flatMap((id) => rows.get(id) ?? [])
    .reverse()
    .map((row) => {
      const detail = view === "conversation" || view === "customer" || view === "score";
      const events = detail ? (index.events.get(row.id) ?? []) : [];
      const replies = events.filter((e) => e.type === "contact.replied");
      let reply = 0;
      const first = row.messages[0].at as string;
      if (view === "score" && first.startsWith(day)) {
        daily.conversations++;
        if (row.state === "resolved" && !row.escalations.length) daily.solved++;
        if (replies.length) {
          daily.responses++;
          daily.firstResponseMs += Date.parse(replies[0].at) - Date.parse(first);
        }
        const arrival = index.visitors.get(row.sender ?? "");
        const p = arrival && visitor(arrival.index).persona;
        if (p && (row.state === "resolved" || row.escalations.length)) {
          let score = index.scores.get(row.id);
          if (!score) {
            const declarations = new Map<string, { asked: boolean; turn: number }>();
            let previous = "";
            const end = events.find((e) => e.type === "contact.escalated" || e.type === "contact.resolved")!.seq;
            for (const event of events) {
              if (event.seq > end) break;
              const data = event.data as { kind: string; message: string };
              if (event.type === "contact.replied") previous = data.kind;
              if (event.type !== "contact.received") continue;
              const turn = Number(data.message.split(":").at(-1)?.split("-")[0]);
              for (const m of customerTurn(p, turn, previous, () => 0.25))
                declarations.set(row.sender + ":" + m.message, { asked: m.asked, turn });
            }
            const lines = [...index.config, ...events]
              .filter((e) => e.seq <= end)
              .sort((a, b) => a.seq - b.seq)
              .map((event) => ({ kind: "event" as const, event, at: event.at }));
            const counts = contactMetrics({ ...p, id: row.id }, undefined, declarations).count(lines);
            score = { verdict: verdicts.find((v) => counts[v])!, kept: counts.kept };
            index.scores.set(row.id, score);
          }
          daily.verdicts[row.sender!] = score.verdict;
          totals[score.verdict]++;
          totals.kept += score.kept;
        }
      }
      return {
        ...row,
        deadline: (row.pendingSince ?? row.waitingSince) + policy!.handoverMs,
        payments: (index.paymentsByParty.get(row.customer) ?? [])
          .map((id) => index.requests.get(id)!)
          .map((r) => ({ ...r, status: r.remaining ? (outcomes.get(r.id) ?? "Open") : "Paid" })),
        messages: (detail ? row.messages : row.messages.slice(0, 1)).map((m) =>
          m.direction === "out"
            ? { ...m, actorId: replies[reply]?.actor.id, delivery: deliveries.get(replies[reply++]?.seq) }
            : m,
        ),
      };
    });
  if (daily.responses) daily.firstResponseMs /= daily.responses;
  return {
    conversations,
    daily,
    currency: index.currency,
    now: space.now().getTime(),
    quality: [...index.holds].filter(([, held]) => held).map(([key]) => String(JSON.parse(key)[0])),
  };
}
sandbox.queries.set("sandbox.overview", {
  permission: "sandbox.overview",
  schema: { ...object({ view: string, id: string }), optional: ["view", "id"] },
  outputSchema: {},
  refuseAgents: true,
  run: (space, input) => overview(space, String(input.view ?? "all"), String(input.id ?? "")),
});
sandbox.queries.set("sandbox.held", {
  permission: "gate.held",
  schema: empty,
  outputSchema: { type: "array" },
  refuseAgents: true,
  run(space) {
    const at = space.now().toISOString();
    return [...deskIndex(space).held.values()].filter((h) => !h.command.expiresAt || h.command.expiresAt > at);
  },
});
