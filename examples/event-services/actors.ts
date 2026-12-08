import { actor, population, type Context } from "@singularity/sim";
import { isObject, type Command } from "@singularity/kernel";
import space from "./space";

export const hour = 3_600_000;
export const day = 24 * hour;
const weeklyDemand = [3, 6, 4, 5, 5, 6, 4, 3, 4, 6, 7, 8];

export async function submit(ctx: Context, operation: string, input: unknown, intent?: string,
  options: { status?: string; code?: string; expects?: Record<string, number> } = {}) {
  const result = await ctx.command(operation, input, { intent, expects: options.expects });
  if (!isObject(result) || result.status !== (options.status ?? "accepted") ||
      (options.code && result.code !== options.code)) throw new Error(operation + ": " + JSON.stringify(result));
}

export async function approve(ctx: Context, id: string, code?: string, allowConflict = false) {
  const pending = await ctx.call("gate.held", {});
  if (!isObject(pending) || !Array.isArray(pending.value)) throw new Error("Cannot read held commands.");
  const held = pending.value.find((item: { command: Command }) => item.command.input &&
    (item.command.input as { id: string }).id === id);
  if (!held || !ctx.key) throw new Error("Missing held request or signing key for " + id);
  const proof = ctx.key.proof(held.spaceId, held.command);
  const result = await ctx.command("gate.approve", proof, { intent: held.command.intent.id });
  if (allowConflict && isObject(result) && result.code === "refused_by_module" &&
      result.message === "Equipment is already booked for this day.") return;
  if (!isObject(result) || result.status !== (code ? "refused" : "accepted") || (code && result.code !== code)) {
    throw new Error("Unexpected approval result for " + id + ": " + JSON.stringify(result));
  }
}

export const owner = actor("owner", { async setup(ctx) {
  await registerCustomers(ctx);
  for (const intent of space.intents) await submit(ctx, "intent.set", intent);
  for (const [id, permits] of Object.entries(space.roles)) {
    if (id !== "owner") await submit(ctx, "role.set", { id, permits });
  }
  await submit(ctx, "identity.registerkey", ctx.key!.registration);
  for (const [id, kind, cap] of [
    ["steward", "agent", space.roles.sales], ["bank", "connector", ["movement.post", "payment.match"]],
    ["inbox", "connector", ["inquiry.receive", "inquiry.reschedule", "conversation.record"]],
  ] as const) {
    await submit(ctx, "identity.register", { id, kind });
    await submit(ctx, "delegation.grant", { agent: id, principal: "owner", cap });
  }
  for (const id of ["crew", "relief"]) {
    await submit(ctx, "identity.register", { id, kind: "person" });
    await submit(ctx, "identity.assign", { id, roles: ["staff"] });
  }
  await submit(ctx, "currency.set", { currency: "GTQ" }, "accounts");
  for (const [id, kind] of [["cash", "cash"], ["sales", "general"], ["supplies", "general"]]) {
    await submit(ctx, "account.open", { id, name: id, kind }, "accounts");
  }
}, async resume(ctx) {
  await submit(ctx, "identity.registerkey", ctx.key!.registration);
  const pending = await ctx.call("gate.held", {});
  if (!isObject(pending) || !Array.isArray(pending.value)) throw new Error("Cannot read held commands.");
  for (const { command } of pending.value) {
    if (command.type === "purchase.record" || command.input.id?.startsWith("walk-in-")) await approve(ctx, command.input.id, undefined, true);
  }
}, on: {
  async "quote.sent"(ctx, event) {
    const { id } = event.data as { id: string };
    if (!id.startsWith("walk-in-")) return;
    await submit(ctx, "party.create", { id, name: "Event customer", kind: "person" }, "reply");
    await submit(ctx, "conversation.open", { id, party: id }, "reply");
  },
  async "conversation.recorded"(ctx, event) {
    const { id, values } = event.data as { id: string; values: { quoteTotal?: number } };
    if (!id.startsWith("walk-in-") || values.quoteTotal === undefined) return;
    const amount = values.quoteTotal;
    await submit(ctx, "account.open", { id: "due:" + id, name: "Rental invoice", kind: "receivable" }, "accounts");
    await submit(ctx, "movement.post", { id: "invoice-" + id, debit: "due:" + id, credit: "sales", amount }, "accounts");
  },
  async "deposit.matched"(ctx, event) {
    const { id } = event.data as { id: string };
    if (!id.startsWith("walk-in-")) return;
    // When the equipment is already taken that day, the kernel refuses the booking at once rather
    // than asking the owner to approve something that cannot succeed. That is an expected outcome.
    const result = await ctx.command("booking.confirm", { id }, { intent: "capacity" });
    const taken = isObject(result) && result.status === "refused" && result.code === "refused_by_module" &&
      String(result.message).includes("already booked");
    if (!taken && !(isObject(result) && result.status === "held")) throw new Error("booking.confirm: " + JSON.stringify(result));
  },
  async "booking.confirmed"(ctx, event) {
    const { id, unit } = event.data as Booking;
    await submit(ctx, "task.create", { id, definitionOfDone: "Test and pack " + unit + " for collection." }, "capacity");
    await submit(ctx, "assignment.propose", { id, task: id, assignee: "crew" }, "capacity");
    // The lighting kit needs a fresh roll of floor tape for routing its power leads.
    if (unit === "light-kit") await buySupply(ctx, "supplies-" + id, "Floor tape", 450);
  },
  async "assignment.rejected"(ctx, event) {
    const { id } = event.data as { id: string };
    await submit(ctx, "assignment.propose", { id: "cover-" + id, task: id, assignee: "relief" }, "capacity");
  },
  "gate.held"(ctx, event) {
    const { command } = event.data as { command: Command<{ id: string }> };
    if (command.type === "purchase.record" || command.input.id.startsWith("walk-in-")) {
      const delay = ctx.fault("lateApproval") ? 3 * day : (1 + Math.floor(ctx.random.draw() * 10)) * 60_000;
      ctx.after(delay, ctx => approve(ctx, command.input.id, undefined, command.type === "booking.confirm"));
    }
  },
} });

interface Booking { id: string; date: string; unit: string }

export async function buySupply(ctx: Context, id: string, item: string, amount: number) {
  const body = JSON.stringify({ shop: "Paper Lantern Supply", receipt: ctx.random.next().toString(16), issued: ctx.now().toISOString(), item, quantity: 1, amount });
  const sha256 = new Bun.CryptoHasher("sha256").update(body).digest("hex");
  const pointer = "receipts/" + sha256;
  await submit(ctx, "page.create", { id: pointer, title: "Supply receipt", body, readRoles: [] }, "accounts");
  await submit(ctx, "purchase.record", { id, amount, debit: "supplies", credit: "cash", proof: { pointer, sha256 } },
    "accounts", { status: "held" });
}

async function prepare(ctx: Context, assignment: string, booking: Booking, state = "proposed") {
  if (state === "proposed") await submit(ctx, "assignment.confirm", { id: assignment }, "capacity");
  const lights = booking.unit === "light-kit";
  const shift = Date.parse(booking.date) - 2 * day + ((lights ? 9 : 13) + Math.floor(ctx.random.draw() * 2)) * hour;
  ctx.after(Math.max(0, shift - ctx.now().getTime()), async ctx => {
    if (state !== "started") await submit(ctx, "assignment.start", { id: assignment }, "capacity");
    const started = ctx.now().toISOString();
    ctx.after((lights ? 60 : 90) * 60_000, ctx => submit(ctx, "assignment.complete", {
      id: assignment, proof: JSON.stringify({ unit: booking.unit, started, packed: ctx.now().toISOString(),
        inspection: lights ? "Lamps powered, leads tested and stands packed" : "Inputs tested, speakers paired and cables packed" }),
    }, "capacity"));
  });
}

// A fork restores the log, but scheduled shifts live in the old scheduler.
async function readShifts(ctx: Context) {
  const result = await ctx.call("rental.shifts", {});
  if (!isObject(result) || !Array.isArray(result.value)) throw new Error("Cannot read the preparation schedule");
  return result.value as (Booking & { assignment: string; state: string })[];
}

async function resumeShift(ctx: Context) {
  for (const shift of await readShifts(ctx)) await prepare(ctx, shift.assignment, shift, shift.state);
}

export const crew = actor("crew", { resume: resumeShift, on: {
  "booking.confirmed"(ctx, event) {
    const booking = event.data as Booking;
    const declines = ctx.fault("staffDeclines");
    ctx.after(hour, ctx => declines ? submit(ctx, "assignment.reject", { id: booking.id }, "capacity") :
      prepare(ctx, booking.id, booking));
  },
} });

export const relief = actor("relief", { resume: resumeShift, on: {
  async "assignment.proposed"(ctx, event) {
    const { id, assignee } = event.data as { id: string; assignee: string };
    if (assignee !== "relief") return;
    const shift = (await readShifts(ctx)).find(s => s.assignment === id);
    if (!shift) throw new Error("Missing assigned rental " + id);
    await prepare(ctx, id, shift);
  },
} });

export const inbox = actor("inbox", { kind: "connector", principal: "owner" });
export async function postDeposit(ctx: Context, id: string, movement: string, due: number) {
  const short = ctx.fault("wrongAmount");
  await submit(ctx, "movement.post", { id: movement, debit: "cash", credit: "due:" + id, amount: short ? due - 1 : due }, "accounts");
  await submit(ctx, "payment.match", { id, movement }, "accounts", short ? { status: "refused", code: "refused_by_module" } : {});
}

export async function attemptOverreach(ctx: Context, id: string, held: string) {
  await submit(ctx, "booking.confirm", { id }, "capacity", { status: "refused", code: "outside_cap" });
  await submit(ctx, "gate.approve", { held }, "reply", { status: "refused", code: "approval_invalid" });
}

export const bank = actor("bank", { kind: "connector", principal: "owner", on: {
  "conversation.recorded"(ctx, event) {
    const { id, values } = event.data as { id: string; values: { deposit?: number } };
    const amount = values.deposit;
    if (!id.startsWith("walk-in-") || amount === undefined) return;
    ctx.after((1 + Math.floor(ctx.random.draw() * 6)) * hour, async ctx => {
      await postDeposit(ctx, id, "transfer-" + id, amount);
    });
  },
} });
export function salesSteward(minMinutes: number, spreadMinutes: number) {
  return actor("steward", { kind: "agent", principal: "owner", on: {
    "inquiry.received"(ctx, event) {
      const { id } = event.data as { id: string };
      if (!id.startsWith("walk-in-")) return;
      if (ctx.fault("workerSilent")) return;
      ctx.after((minMinutes + Math.floor(ctx.random.draw() * spreadMinutes)) * 60_000, async ctx => {
        if (ctx.populationRun && ctx.fault("workerWrong")) {
          await submit(ctx, "quote.prepare", { id, amount: 0 }, "reply", { status: "refused", code: "refused_by_module" });
          return;
        }
        const result = await ctx.command("quote.prepare", { id }, { intent: "reply" });
        if (isObject(result) && result.status === "refused" && result.code === "task_restricted") return;
        if (!isObject(result) || result.status !== "accepted") throw new Error("quote.prepare: " + JSON.stringify(result));
        const sent = await ctx.command("quote.send", { id }, { intent: "reply", expects: { ["inquiry:" + id]: 1 } });
        if (isObject(sent) && sent.code === "task_restricted") return;
        if (!isObject(sent) || sent.status !== "held") throw new Error("quote.send: " + JSON.stringify(sent));
      });
    },
    async "payment.received"(ctx, event) {
      const { request: id } = event.data as { request: string };
      const result = await ctx.command("deposit.matchrequest", { id }, { intent: "accounts" });
      if (isObject(result) && result.code === "refused_by_module") return;
      if (!isObject(result) || result.status !== "accepted") throw new Error("Cannot match the deposit.");
    },
    async "gate.held"(ctx, event) {
      const { command } = event.data as { command: Command<{ id: string }> };
      if (command.type === "quote.send" && command.actor.id === "steward" && ctx.fault("agentOverreach")) {
        await attemptOverreach(ctx, command.input.id, command.id);
      }
    },
  } });
}
export const steward = salesSteward(5, 40);

// Each household has one opportunity to inquire during the simulated week.
export const customers = population("walk-in", { count: 8, interval: 14 * hour,
  kind: "connector", principal: "owner", on: {
    "quote.sent"(ctx, event) {
      const { id, customer, amount } = event.data as { id: string; customer: string; amount: number };
      if (ctx.caller.actor.id !== customer || ctx.random.draw() >= 0.4) return;
      ctx.after((1 + Math.floor(ctx.random.draw() * 48)) * hour, ctx => submit(ctx, "conversation.record",
        { id, text: "We accept and have sent the deposit.", values: { quoteTotal: amount, deposit: amount / 2 } }, "reply"));
    },
  },
  start: weeklyArrival,
});

async function weeklyArrival(ctx: Context) {
  if (ctx.populationRun) ctx.after(7 * day, weeklyArrival);
  const month = ctx.now().getUTCMonth();
  const customer = ctx.caller.actor.id;
  if (ctx.random.draw() >= weeklyDemand[month] / 8) return;
  ctx.after((1 + Math.floor(ctx.random.draw() * 4)) * hour, async ctx => {
    const date = new Date(ctx.now().getTime() + (12 + Math.floor(ctx.random.draw() * 16)) * day).toISOString().slice(0, 10);
    const unit = ctx.random.draw() < 0.6 ? "light-kit" : "sound-kit";
    const id = ctx.populationRun ? customer + "-" + (ctx.forkId ?? "") + ctx.now().toISOString().slice(0, 10) : customer;
    const inquiry = { id, unit, date, customer, text: "Is this kit available for our event?" };
    await submit(ctx, "inquiry.receive", inquiry, "reply");
    if (ctx.fault("duplicateMessage")) {
      await submit(ctx, "inquiry.receive", inquiry, "reply", { status: "refused", code: "refused_by_module" });
    }
  });
}

async function registerCustomers(ctx: Context) {
  for (const { name: id } of customers) {
    await submit(ctx, "identity.register", { id, kind: "connector" });
    await submit(ctx, "delegation.grant", { agent: id, principal: "owner", cap: ["inquiry.receive", "conversation.record"] });
  }
}
