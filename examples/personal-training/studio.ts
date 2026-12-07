import { defineModule, type Projection } from "@singularity/kernel";
import { erp, object, record, string } from "@singularity/modules";

export const terms = { sessions: 2, unit: 137, coachFee: 53, sessionMinutes: 60, lateCancelHours: 24 };
export const hours = { "coach-dawn": 9, "coach-dusk": 17 } as const;
const byId = object({ id: string });
const booking = object({ id: string, client: string, coach: string, slot: string });
const match = object({ client: string, movement: string });
const change = object({ id: string, slot: string });
const outcome = object({ id: string, outcome: { type: "enum", values: ["attended", "absent"] } });
type Session = { id: string; client: string; coach: string; slot: string; state: string };
const sessions: Projection<Map<string, Session>> = {
  init: () => new Map(),
  apply(rows, event) {
    const data = event.data as Session & { outcome: string };
    if (event.type === "session.booked") return new Map(rows).set(data.id, { ...data, state: "pending" });
    const row = rows.get(data.id);
    if (!row) return rows;
    switch (event.type) {
      case "session.moved": return new Map(rows).set(row.id, { ...row, slot: data.slot, state: "pending" });
      case "session.confirmed": return new Map(rows).set(row.id, { ...row, state: "confirmed" });
      case "session.declined": return new Map(rows).set(row.id, { ...row, state: "declined" });
      case "session.released": return new Map(rows).set(row.id, { ...row, state: "cancelled" });
      case "session.cancelled": return new Map(rows).set(row.id, { ...row, state: "late-cancel" });
      case "session.closed": return new Map(rows).set(row.id, { ...row, state: data.outcome });
      default: return rows;
    }
  },
};
const credits: Projection<Map<string, number>> = {
  init: () => new Map(),
  apply(rows, event) {
    const data = event.data as { client: string; count: number };
    const delta = event.type === "package.matched" ? terms.sessions :
      event.type === "session.charged" ? -1 : event.type === "package.returned" ? -data.count : 0;
    return delta ? new Map(rows).set(data.client, (rows.get(data.client) ?? 0) + delta) : rows;
  },
};
const receipts: Projection<Set<string>> = {
  init: () => new Set(),
  apply: (rows, event) => event.type === "package.matched"
    ? new Set(rows).add((event.data as { movement: string }).movement) : rows,
};
const active = (row: Session) => row.state === "pending" || row.state === "confirmed";
function available(rows: Map<string, Session>, credits: Map<string, number>, client: string) {
  return (credits.get(client) ?? 0) - [...rows.values()].filter(row => row.client === client && active(row)).length;
}
function slotError(rows: Map<string, Session>, coach: string, slot: string, now: Date, except?: string) {
  const date = new Date(slot);
  if (!Object.hasOwn(hours, coach) || date.toJSON() !== slot || date.getUTCHours() !== hours[coach as keyof typeof hours] ||
      !slot.endsWith(":00:00.000Z")) return "Outside coach hours.";
  if (date <= now) return "Slot has already started.";
  if ([...rows.values()].some(row => row.id !== except && row.coach === coach && row.slot === slot && !["declined", "cancelled"].includes(row.state))) {
    return "Coach slot taken.";
  }
}
const returned = object({ client: string, count: { type: "number" } });
const clientOnly = object({ client: string });
export const studio = defineModule({
  name: "studio", projections: { sessions, credits, receipts, movements: erp.projections.movements },
  events: {
    "package.matched": { v: 1, schema: match }, "package.returned": { v: 1, schema: returned },
    "session.booked": { v: 1, schema: booking }, "session.moved": { v: 1, schema: { ...booking, optional: ["coach", "client"] } },
    "session.confirmed": { v: 1, schema: { ...booking, optional: ["coach", "client", "slot"] } }, "session.declined": { v: 1, schema: byId },
    "session.closed": { v: 1, schema: outcome }, "session.charged": { v: 1, schema: clientOnly },
    "session.released": { v: 1, schema: byId },
    "reminder.drafted": { v: 1, schema: byId }, "session.cancelled": { v: 1, schema: byId },
  },
  commands: {
    "package.match": { schema: match, decide({ movements, receipts }, { input }) {
      const payment = movements.get(input.movement);
      if (receipts.has(input.movement) || payment?.debit !== "cash" || payment.credit !== "advance-" + input.client ||
          payment.amount !== terms.unit * terms.sessions) return { refusal: "No unused receipt for this client and package." };
      return record("package.matched", "package:" + input.client, input);
    } },
    "package.return": { schema: clientOnly, decide({ credits, sessions }, { input }) {
      const count = available(sessions, credits, input.client);
      if (count < 1) return { refusal: "No unused sessions to return." };
      return record("package.returned", "package:" + input.client, { ...input, count });
    } },
    "session.book": { schema: booking, decide({ sessions, credits }, { input }, { now }) {
      if (!input.id.trim() || sessions.has(input.id)) return { refusal: "Expected a new session." };
      if (available(sessions, credits, input.client) < 1) return { refusal: "No available package credit." };
      const refusal = slotError(sessions, input.coach, input.slot, now);
      return refusal ? { refusal } : record("session.booked", "session:" + input.id, input);
    } },
    "session.move": { schema: change, decide({ sessions }, { input, actor }, { now }) {
      const row = sessions.get(input.id);
      if (!row || !active(row) || ![row.client, row.coach].includes(actor.id)) return { refusal: "Expected the client or coach of an open session." };
      // A move must not dodge a charge: nobody moves a session that has started, and a client
      // cannot move one inside the late-cancellation window.
      const remaining = Date.parse(row.slot) - now.getTime();
      if (remaining <= 0) return { refusal: "Session has started." };
      if (actor.id === row.client && remaining <= terms.lateCancelHours * 3_600_000) {
        return { refusal: "Too late to move this session. A cancellation now is charged." };
      }
      const refusal = slotError(sessions, row.coach, input.slot, now, row.id);
      return refusal ? { refusal } : record("session.moved", "session:" + row.id, { ...input, client: row.client, coach: row.coach });
    } },
    "session.cancel": { schema: byId, decide({ sessions }, { input, actor }, { now }) {
      const row = sessions.get(input.id);
      if (!row || !active(row) || row.client !== actor.id) return { refusal: "Expected the client of an open session." };
      const remaining = Date.parse(row.slot) - now.getTime();
      // The coach never confirmed this session, so nothing was promised: the client releases it freely
      // at any time. (A coach's move also needs fresh confirmation, so it opens the same choice.)
      if (row.state === "pending") return record("session.released", "session:" + row.id, input);
      if (remaining <= 0) return { refusal: "Session has started." };
      if (remaining > terms.lateCancelHours * 3_600_000) return record("session.released", "session:" + row.id, input);
      return { events: [...record("session.cancelled", "session:" + row.id, input).events,
        ...record("session.charged", "package:" + row.client, { client: row.client }).events] };
    } },
    "session.confirm": coachDecision("session.confirmed"),
    "session.decline": coachDecision("session.declined"),
    "session.close": { schema: outcome, decide({ sessions }, { actor, input }, { now }) {
      const row = sessions.get(input.id);
      if (row?.state !== "confirmed" || actor.id !== row.coach) return { refusal: "Only the assigned coach can close a confirmed session." };
      if (now.getTime() < Date.parse(row.slot)) return { refusal: "Session has not started." };
      return { events: [...record("session.closed", "session:" + row.id, input).events,
        ...record("session.charged", "package:" + row.client, { client: row.client }).events] };
    } },
    "reminder.draft": { schema: byId, decide({ sessions }, { input }) {
      if (sessions.get(input.id)?.state !== "confirmed") return { refusal: "Expected a confirmed session." };
      return record("reminder.drafted", "reminder:" + input.id, input);
    } },
  },
});
function coachDecision(type: string) {
  return { schema: byId, decide({ sessions }: { sessions: Map<string, Session> }, { actor, input }: { actor: { id: string }; input: { id: string } },
    { now }: { now: Date }) {
    const row = sessions.get(input.id);
    if (row?.state !== "pending" || actor.id !== row.coach) return { refusal: "Expected the assigned coach of a pending session." };
    // Confirming after the slot would let a coach charge for a session that never had a promise.
    if (type === "session.confirmed" && now.getTime() >= Date.parse(row.slot)) return { refusal: "Session has started." };
    return record(type, "session:" + row.id, type === "session.confirmed"
      ? { ...input, client: row.client, coach: row.coach, slot: row.slot } : input);
  } };
}

