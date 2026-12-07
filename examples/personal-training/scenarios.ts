import { inject, scenario, type Step } from "@singularity/sim";
import { approve, day, payment, send } from "./actors";

const client = "client-1", coach = "coach-dawn";
const row = { id: "first", client, coach, slot: "2027-01-05T09:00:00.000Z" };
const id = { id: row.id };
const later = { ...id, slot: "2027-01-06T09:00:00.000Z" };
function act(actor: string, type: string, input: unknown, message?: string, after = 0): Step {
  return { actor, after, run: ctx => send(ctx, type, input, message ? "refused" : "accepted", undefined, message) };
}
const receipt = act("bank", "movement.post", payment("receipt", client));
const match: Step = { actor: "books", async run(ctx) {
  const input = { client, movement: "receipt" };
  await send(ctx, "package.match", input);
  // A repeated notice must never create another package.
  if (ctx.random.draw() < 0.5) await send(ctx, "package.match", input, "refused");
} };
const book = act("owner", "session.book", row);
const confirm = act(coach, "session.confirm", id);
const funded = [receipt, match];
const booked = [...funded, book, confirm];
const close = (outcome: string, actor = coach, message?: string, after = 0) =>
  act(actor, "session.close", { ...id, outcome }, message, after);
function pay(id: string, debit: string, amount: number): Step[] {
  return [{ actor: "owner", run: ctx => send(ctx, "movement.post", { id, debit, credit: "cash", amount }, "held") },
    { actor: "owner", run: ctx => approve(ctx, id) }];
}
function path(name: string, steps: Step[]) {
  return scenario(name, { world: "personal-training", seed: 1, steps: [{ ...steps[0], after: 1 }, ...steps.slice(1)] });
}
export const scenarios = [
  path("attendance-and-refund", [...booked, close("attended", "coach-dusk", "Only the assigned coach can close a confirmed session."),
    close("attended", coach, undefined, day + 9 * 3_600_000), ...pay("coach-fee", "fee-" + coach, 53),
    act("owner", "package.return", { client }), ...pay("refund", "advance-" + client, 137)]),
  path("decision-time", [...booked,
    close("attended", coach, "Session has not started."), close("absent", coach, "Session has not started."),
    act("owner", "session.book", { ...row, id: "past", slot: "2027-01-03T09:00:00.000Z" }, "Slot has already started."),
    act(client, "session.cancel", id),
    act("owner", "session.book", { ...row, id: "replacement" }),
    act(client, "session.cancel", { id: "replacement" }),
    act("owner", "package.return", { client }), ...pay("full-refund", "advance-" + client, 274)]),
  path("client-cannot-match", [receipt,
    { actor: client, run: ctx => send(ctx, "package.match", { movement: "receipt", client }, "refused") }]),
  path("desk-cannot-return", [...funded, { actor: "desk-worker", run: ctx => send(ctx, "package.return", { client }, "refused") }]),
  path("desk-budget", [...booked, ...[1, 2, 3, 4].map(n => ({
    actor: "desk-worker", run: (ctx: Parameters<typeof send>[0]) => send(ctx, "reminder.draft", id,
      n === 4 ? "refused" : "accepted", { seat: "desk", type: "reminder.draft", caseId: "case-" + n },
      n === 4 ? "The seat has spent its daily budget." : undefined),
  }))]),
  path("doubleBooking", [...booked, inject("doubleBooking", act("owner", "session.book", { ...row, id: "second" }, "Coach slot taken."))]),
  path("staffDeclines", [...funded, book, inject("staffDeclines", act(coach, "session.decline", id)),
    act("owner", "session.book", { ...row, id: "replacement" })]),
  path("latePayment", [act("owner", "session.book", row, "No available package credit."),
    inject("lateMessage", { ...receipt, after: day }), match, book]),
  path("wrongReference", [inject("wrongReference", act("bank", "movement.post", payment("receipt", "client-2"))),
    act("books", "package.match", { client, movement: "receipt" }, "No unused receipt for this client and package."),
    act("owner", "session.book", row, "No available package credit.")]),
  path("factChanges", [...booked, inject("factChanges", { actor: client, run: ctx => send(ctx, "session.move", {
    ...id, slot: new Date(Date.parse(later.slot) + Math.floor(ctx.random.draw() * 7) * day).toISOString(),
  }) }),
    close("attended", coach, "Only the assigned coach can close a confirmed session."), confirm,
    act(coach, "session.move", { ...later, slot: "2027-01-07T09:00:00.000Z" }), confirm,
    close("absent", coach, undefined, 3 * day + 9 * 3_600_000)]),
  path("late-cancellation", [...booked, act(client, "session.cancel", id, undefined, day + 8 * 3_600_000)]),
  // Every way found so far to dodge a charge or earn an unearned one, each refused or charged.
  path("no-dodging", [...booked,
    act(client, "session.move", later, "Too late to move this session. A cancellation now is charged.", day + 8 * 3_600_000),
    act(coach, "session.move", later), confirm,
    close("absent", coach, undefined, day + 2 * 3_600_000),
    act("owner", "session.book", { ...row, id: "second", slot: "2027-01-08T09:00:00.000Z" }),
    act(coach, "session.confirm", { id: "second" }, "Session has started.", 2 * day),
    act(client, "session.move", { id: "second", slot: "2027-01-10T09:00:00.000Z" }, "Session has started."),
    act(client, "session.cancel", { id: "second" })]),
];

