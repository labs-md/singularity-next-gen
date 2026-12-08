import { isObject, type Command } from "@singularity/kernel";
import { actor, population, type Context } from "@singularity/sim";
import space from "./space";

export const day = 86_400_000;
const { hours, terms } = space.settings;
export const intent = "training";
export async function send(ctx: Context, op: string, input: unknown, status = "accepted",
  task?: Command["task"], message?: string) {
  const result = await ctx.command(op, input, { intent, task });
  if (!isObject(result) || result.status !== status || (message && result.message !== message)) {
    throw new Error(op + " returned " + JSON.stringify(result));
  }
}
export async function approve(ctx: Context, id: string) {
  const answer = await ctx.call("gate.held", {});
  if (!isObject(answer) || !Array.isArray(answer.value)) throw new Error("Cannot read holds.");
  const held = answer.value.find(row => row.command.input.id === id);
  if (!held || !ctx.key) throw new Error("Missing payment or signing key.");
  await send(ctx, "gate.approve", ctx.key.proof(held.spaceId, held.command));
}
export function payment(id: string, client: string) {
  return { id, debit: "cash", credit: "advance-" + client, amount: terms.sessions * terms.unit };
}
function selection(type: string, caseId: string) { return { seat: "desk", type, caseId }; }
function bookings(ctx: Context, movement: string, client: string) {
  const coach = client === "client-1" ? "coach-dawn" : "coach-dusk";
  return [1, 4].map((days, index) => {
    const slot = new Date(ctx.now().getTime() + days * day);
    slot.setUTCHours(hours[coach], 0, 0, 0);
    return { id: movement + "-" + (index + 1), client, coach, slot: slot.toISOString() };
  });
}
async function arrival(ctx: Context) {
  if (!ctx.populationRun) return;
  const client = ctx.caller.actor.id;
  const id = client + "-" + (ctx.forkId ?? "") + ctx.now().toISOString().slice(0, 10);
  await send(ctx, "conversation.record", { id: client, text: "I would like another package.", values: { id, client } });
  ctx.after((7 + Math.floor(ctx.random.draw() * 7)) * day, arrival);
}
export const clients = population("client", { count: 2, interval: 2 * day,
  start(ctx) { ctx.after(1, arrival); }, on: {
    async "session.confirmed"(ctx, event) {
      if (!ctx.populationRun || event.streamVersion !== 2) return;
      const { id } = event.data as { id: string };
      const row = event.data as { client: string; slot: string };
      if (row.client !== ctx.caller.actor.id || !ctx.fault("factChanges")) return;
      const slot = new Date(Date.parse(row.slot) + day).toISOString();
      ctx.after(120_000, async ctx => {
        // A session close to its start can no longer be moved by the client; that refusal is the rule
        // working, not a failure. Any other answer is unexpected.
        const result = await ctx.command("session.move", { id, slot }, { intent });
        if (isObject(result) && (result.status === "accepted" || (result.status === "refused" &&
          result.message === "Too late to move this session. A cancellation now is charged."))) return;
        throw new Error("session.move returned " + JSON.stringify(result));
      });
    },
    "session.booked"(ctx, event) {
      const row = event.data as { id: string; client: string; slot: string };
      if (!ctx.populationRun || row.client !== ctx.caller.actor.id || ctx.random.draw() >= 0.12) return;
      ctx.after(Date.parse(row.slot) - ctx.now().getTime() - 3_600_000, async ctx => {
        const result = await ctx.command("session.cancel", { id: row.id }, { intent });
        if (isObject(result) && (result.status === "accepted" || result.message === "Expected the client of an open session.")) return;
        throw new Error("Unexpected cancellation result.");
      });
    },
  } });
export const bank = actor("bank", { kind: "connector", principal: "owner", on: {
  "conversation.recorded"(ctx, event) {
    if (!ctx.populationRun) return;
    const { values } = event.data as { values: { id: string; client: string } };
    ctx.after(ctx.fault("lateMessage") ? 2 * day : 60_000,
      ctx => send(ctx, "movement.post", payment(values.id, values.client)));
  },
} });
export const bookkeeper = actor("books", { kind: "code", principal: "owner", on: {
  async "session.charged"(ctx, event) {
    const { client } = event.data as { client: string };
    await send(ctx, "movement.post", { id: "earned-" + event.id, debit: "advance-" + client, credit: "earned", amount: terms.unit });
  },
  async "movement.posted"(ctx, event) {
    const data = event.data as { id: string; debit: string; credit: string };
    if (!ctx.populationRun || data.debit !== "cash") return;
    const client = data.credit.slice("advance-".length);
    if (ctx.fault("wrongReference")) {
      await send(ctx, "package.match", { movement: data.id, client: "unknown" }, "refused");
    }
    await send(ctx, "package.match", { movement: data.id, client });
  },
} });
// The desk worker proposes until its seat's daily budget is spent, then stops for the day.
async function propose(ctx: Context, op: string, input: { id: string }, caseId: string) {
  const result = await ctx.command(op, input, { intent, task: selection(op, caseId) });
  if (isObject(result) && result.status === "refused" && result.code === "budget_exhausted") return false;
  if (!isObject(result) || result.status !== "accepted") throw new Error(op + " returned " + JSON.stringify(result));
  return true;
}
export const steward = actor("desk-worker", { kind: "agent", principal: "owner", on: {
  async "package.matched"(ctx, event) {
    if (!ctx.populationRun) return;
    const { movement, client } = event.data as { movement: string; client: string };
    for (const row of bookings(ctx, movement, client)) {
      if (!await propose(ctx, "session.book", row, row.id)) return;
    }
  },
  async "session.confirmed"(ctx, event) {
    if (!ctx.populationRun) return;
    const { id } = event.data as { id: string };
    await propose(ctx, "reminder.draft", { id }, id + "-" + event.streamVersion);
  },
} });
export const coaches = Object.keys(hours).map(coach => actor(coach, { on: {
  async "session.booked"(ctx, event) {
    const row = event.data as { id: string; coach: string; slot: string };
    if (!ctx.populationRun || row.coach !== coach) return;
    if (ctx.fault("staffDeclines")) return send(ctx, "session.decline", { id: row.id });
    await send(ctx, "session.confirm", { id: row.id });
  },
  async "session.moved"(ctx, event) {
    if (!ctx.populationRun) return;
    const { id } = event.data as { id: string };
    if ((event.data as { coach: string }).coach === coach) await send(ctx, "session.confirm", { id });
  },
  async "session.confirmed"(ctx, event) {
    if (!ctx.populationRun || event.actor.id !== coach) return;
    const row = event.data as { id: string; slot: string };
    const draw = ctx.random.draw();
    const outcome = draw < 0.2 ? "absent" : "attended";
    ctx.after(Date.parse(row.slot) - ctx.now().getTime(), async ctx => {
      const result = await ctx.command("session.close", { id: row.id, outcome }, { intent });
      if (isObject(result) && (result.status === "accepted" || result.message === "Only the assigned coach can close a confirmed session." || result.message === "Session has not started.")) return;
      throw new Error("Unexpected attendance result.");
    });
  },
} }));
async function setup(ctx: Context) {
  async function admin(type: string, input: unknown) {
    const result = await ctx.command(type, input);
    if (!isObject(result) || result.status !== "accepted") throw new Error(type + ": " + JSON.stringify(result));
  }
  await admin("intent.set", space.intents[0]);
  await admin("identity.registerkey", ctx.key!.registration);
  for (const [id, permits] of Object.entries(space.roles)) await admin("role.set", { id, permits });
  for (const [role, people] of [["coach", coaches], ["client", clients]] as const) {
    for (const { name: id } of people) {
      await admin("identity.register", { id, kind: "person" });
      await admin("identity.assign", { id, roles: [role] });
    }
  }
  for (const [id, kind, cap] of [["desk-worker", "agent", ["session.book", "reminder.draft"]],
    ["books", "code", ["package.match", "movement.post"]], ["bank", "connector", ["movement.post"]]] as const) {
    await admin("identity.register", { id, kind });
    await admin("delegation.grant", { agent: id, principal: "owner", cap });
  }
  await send(ctx, "seat.create", { id: "desk", holder: "desk-worker", area: "scheduling", intents: [intent], budget: 3,
    tasks: ["session.book", "reminder.draft"].map(type => ({ type, mode: "shadow" })) });
  await send(ctx, "currency.set", { currency: "GTQ" });
  for (const id of ["cash", "earned", ...clients.map(c => "advance-" + c.name), ...coaches.map(c => "fee-" + c.name)]) {
    await send(ctx, "account.open", { id, kind: id === "cash" ? "cash" : "general", name: id });
  }
  for (const { name: id } of clients) {
    await send(ctx, "party.create", { id, name: id, kind: "person" });
    await send(ctx, "conversation.open", { id, party: id });
  }
}
export const owner = actor("owner", { setup, resume: ctx => send(ctx, "identity.registerkey", ctx.key!.registration), on: {
  async "conversation.recorded"(ctx, event) {
    if (!ctx.populationRun) return;
    const { values } = event.data as { values: { id: string; client: string } };
    const credits = await ctx.call("studio.credits", {});
    if (isObject(credits) && isObject(credits.value) && !credits.value[values.client]) {
      const [row] = bookings(ctx, values.id, values.client);
      await send(ctx, "session.book", row, "refused", undefined, "No available package credit.");
    }
  },
  "shadow.proposed"(ctx, event) {
    if (!ctx.populationRun) return;
    const { task, caseId, proposal } = event.data as {
      task: string; caseId: string; proposal: { input: { id: string; slot?: string } };
    };
    ctx.after(60_000, async ctx => {
      const row = { ...proposal.input };
      if (row.slot && ctx.random.draw() < 0.12) row.slot = new Date(Date.parse(row.slot) + day).toISOString();
      const result = await ctx.command(task, row, { intent, task: selection(task, caseId) });
      // By the time the owner acts, the proposed slot may be taken or already started. The owner
      // then declines the proposal with a reason instead of performing it.
      if (isObject(result) && result.status === "refused" &&
          ["Coach slot taken.", "Slot has already started."].includes(String(result.message))) {
        return send(ctx, "seat.close", { id: "desk", task, caseId, reason: "The proposed slot is no longer available." });
      }
      if (!isObject(result) || result.status !== "accepted") throw new Error(task + " returned " + JSON.stringify(result));
      if (task === "session.book" && row.id.endsWith("-1") && ctx.fault("doubleBooking")) {
        await send(ctx, task, { ...row, id: row.id + "-duplicate" }, "refused", undefined, "Coach slot taken.");
      }
    });
  },
  async "session.closed"(ctx, event) {
    if (!ctx.populationRun) return;
    const { id, outcome } = event.data as { id: string; outcome: string };
    if (outcome !== "attended") return;
    const coach = event.actor.id;
    await send(ctx, "movement.post", { id: "fee-" + id, debit: "fee-" + coach, credit: "cash", amount: terms.coachFee }, "held");
    await approve(ctx, "fee-" + id);
  },
} });

