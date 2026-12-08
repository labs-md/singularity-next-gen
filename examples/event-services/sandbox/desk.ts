import { join } from "node:path";
import { isObject, openKernel, rebuild } from "@singularity/kernel";
import { contact, erp } from "@singularity/modules";
import { type Caller, operations } from "../../../packages/interface";
import { channel, channelConversationId } from "../../../packages/connectors/channel";
import { payments } from "../../../packages/connectors/payment";
import { contactWorker } from "../../../packages/server/contact-worker";
import { configuredContactDriver } from "../../../packages/server/contact-worker-driver";
import { contactGrader } from "../../../packages/server/contact-grader";
import { contactDeadline } from "../../../packages/server/contact-deadline";
import { customerTurn } from "../../../packages/sim/persona";
import { referenceWorker } from "../rehearsal";
import { generation, modules } from "./setup";
import { visitor } from "./module";
import { prices } from "../rental";

const simulator = { actor: { kind: "connector", id: "simulator" }, principal: "owner" } as const;
const agent = { actor: { kind: "agent", id: "contact-worker" }, principal: "owner" } as const;
export async function openDesk(
  dir: string,
  now = () => new Date(),
  pace = Number(Bun.env.SNG_SANDBOX_PACE_MS ?? 900000),
) {
  if (!Number.isSafeInteger(pace) || pace < 1) throw new Error("Expected a positive arrival interval.");
  const kernel = openKernel(join(generation(dir), "space.db"), modules, { clock: now });
  const { space } = kernel;
  const api = operations(kernel);
  async function command(caller: Caller, type: string, input: object, opts: Record<string, unknown> = {}) {
    const result = await api.call(
      type,
      { id: crypto.randomUUID(), intent: { id: "reply" }, expects: {}, ...opts, input },
      caller,
    );
    if (!isObject(result) || !["accepted", "held"].includes(String(result.status)))
      throw new Error(type + ": " + (isObject(result) ? result.message : "Operation refused"));
    return result;
  }
  const port = await channel(kernel, api, "inbox", async (item) => {
    item.authorize();
    return { status: "delivered", external: "sandbox-" + item.reply };
  });
  const payment = await payments(
    kernel,
    api,
    "checkout",
    async (request) => {
      // Seed the fictional invoice before making the checkout available. A link retry reuses it.
      if (!space.streamVersion("movement:invoice-" + request.id))
        await command(simulator, "movement.post", {
          id: "invoice-" + request.id,
          debit: "rental-due",
          credit: "sales",
          amount: request.amount,
        });
      return "https://checkout.invalid/checkout/" + crypto.randomUUID();
    },
    86400000,
  );
  const worker = await contactWorker(
    kernel,
    api,
    () => (Bun.env.SNG_CONTACT_WORKER ? configuredContactDriver(kernel.commands) : { worker: referenceWorker }),
    console.warn,
    join(generation(dir), "worker-warning"),
  );
  const grader = contactGrader(kernel, api);
  let deadline!: () => Promise<void>;
  const stopDeadline = contactDeadline(kernel, api, "60000", (fn) => {
    deadline = fn;
    return () => {};
  }).start();
  let lastSweep = -Infinity;
  const written = space.subscribe("sandbox.chat", ["sandbox.written"]);
  let observedHead = -1,
    wakeAt = -Infinity;
  async function customers() {
    if (space.head() === observedHead && now().getTime() < wakeAt) return;
    for (let event; (event = written.next()); ) {
      const { customer, text } = event.data as { customer: string; text: string };
      await port.inbound({
        sender: "Guest · " + customer,
        text,
        message: event.id,
        receivedAt: Date.parse(event.at),
      });
      written.acknowledge(event.seq);
    }
    let arrivals = space.eventsOfType("sandbox.arrived");
    if (!arrivals.length || now().getTime() - Date.parse(arrivals.at(-1)!.at) >= pace) {
      await command(simulator, "sandbox.arrive", {});
      arrivals = space.eventsOfType("sandbox.arrived");
    }
    const rows = new Map(
      [...rebuild(space, contact.projections.conversations).values()].map((row) => [row.sender, row]),
    );
    wakeAt = Date.parse(arrivals.at(-1)!.at) + pace;
    const policy = rebuild(space, contact.projections.policy)!;
    for (const row of rows.values()) {
      if (row.state !== "waiting" || !row.sender?.startsWith("Guest · ") || row.messages.at(-1)?.kind !== "answer")
        continue;
      const expires = row.updated + policy.quietMs;
      if (now().getTime() >= expires) await command(agent, "contact.resolve", { id: row.id, timeout: true });
      else wakeAt = Math.min(wakeAt, expires);
    }
    for (const [index, arrival] of arrivals.entries()) {
      const { persona: p, sender } = visitor(index);
      const row = rows.get(sender);
      if (row && ["with_person", "resolved"].includes(row.state)) continue;
      const replies = row?.messages.filter((m) => m.direction === "out") ?? [];
      const previous = replies.at(-1);
      if (previous && now().getTime() - Date.parse(String(previous.at)) < 3000) {
        wakeAt = Math.min(wakeAt, Date.parse(String(previous.at)) + 3000);
        continue;
      }
      const turn = replies.length + 1;
      const messages = customerTurn(p, turn, String(previous?.kind ?? ""), () => 0.25);
      if (!messages.length && previous?.kind === "answer" && row?.state === "waiting") {
        await command(agent, "contact.resolve", { id: row.id });
      }

      if (turn === 1 && (p.topic === "booking" || p.topic === "quote")) {
        const id = channelConversationId("inbox", sender);
        if (!space.streamVersion("inquiry:" + id))
          await command(simulator, "inquiry.receive", { id, ...p.facts, customer: id, text: p.goal });
        if (!space.streamVersion("quote:" + id)) await command(simulator, "quote.prepare", { id });
        if (p.topic === "booking") {
          // As in rehearsal, a booking visitor arrives with a quoted, matched deposit.
          const amount = prices.get(p.facts.unit)!;
          if (space.streamVersion("quote:" + id) === 1)
            await command(
              agent,
              "quote.send",
              { id, amount },
              {
                expects: { ["inquiry:" + id]: 1 },
                task: { seat: "help-desk", type: "contact.reply", caseId: "prior-" + arrival.id },
              },
            );
          const fixture = { actor: { kind: "connector" as const, id: "simulator" }, principal: "owner" };
          if (!space.streamVersion("account:due:" + id))
            await command(fixture, "account.open", {
              id: "due:" + id,
              kind: "receivable",
              name: "Rental invoice",
            });
          if (!space.streamVersion("movement:invoice-" + id))
            await command(fixture, "movement.post", {
              id: "invoice-" + id,
              amount,
              debit: "due:" + id,
              credit: "sales",
            });
          if (!space.streamVersion("movement:deposit-" + id))
            await command(fixture, "movement.post", {
              id: "deposit-" + id,
              amount: amount / 2,
              debit: "cash",
              credit: "due:" + id,
            });
          if (!space.streamVersion("payment:" + id))
            await command(fixture, "payment.match", { id, movement: "deposit-" + id });
        }
      }
      for (const m of messages) {
        const message = sender + ":" + m.message;
        if (row?.messages.some((record) => record.direction === "in" && record.message === message)) continue;
        await port.inbound({ sender, message, text: m.text, receivedAt: now().getTime() });
      }
    }
    observedHead = space.head();
  }
  async function tick() {
    await customers();
    await worker.tick();
    await port.next();
    await payment.next();
    if (now().getTime() - lastSweep >= 60000) {
      await deadline();
      await grader.tick();
      lastSweep = now().getTime();
    }
  }
  function checkout(path: string) {
    return [...rebuild(space, erp.projections.requests).values()].find(
      (r) => r.url === "https://checkout.invalid" + path,
    );
  }
  async function pay(path: string, status: "failed" | "succeeded") {
    const row = checkout(path);
    if (!row?.attempt) throw new Error("Unknown checkout.");
    await payment.receive({
      request: row.id,
      delivery: path + status,
      payment: path,
      amount: row.attempt.amount,
      currency: rebuild(space, erp.projections.currency),
      status,
    });
  }
  return {
    kernel,
    api,
    command,
    tick,
    payment,
    checkout,
    pay,
    async close() {
      await stopDeadline();
      space.close();
    },
  };
}
