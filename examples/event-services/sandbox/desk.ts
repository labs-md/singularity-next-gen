import type { Command } from "@singularity/kernel";
export type Held = {
  command: Command<{ id?: string; text?: string }>;
  spaceId: string;
  display?: { text: string };
};
import { join } from "node:path";
import { isObject, openKernel, checkpointProjections } from "@singularity/kernel";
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
import { generation, modules, updateDeskRole } from "./setup";
import { visitor, deskIndex, type overview } from "./module";
import { prices } from "../rental";

const simulator = { actor: { kind: "connector", id: "simulator" }, principal: "owner" } as const;
const agent = { actor: { kind: "agent", id: "contact-worker" }, principal: "owner" } as const;
export async function openDesk(
  dir: string,
  now = () => new Date(),
  pace = Number(Bun.env.SNG_SANDBOX_PACE_MS ?? 900000),
  folder = generation(dir),
  origin = "https://checkout.invalid",
) {
  if (!Number.isSafeInteger(pace) || pace < 1) throw new Error("Expected a positive arrival interval.");
  const kernel = openKernel(join(folder, "space.db"), modules, { clock: now });
  const { space } = kernel;
  await updateDeskRole(kernel);
  checkpointProjections(space);
  const api = operations(kernel);
  async function read<T>(who: Caller, op: string, input = {}) {
    const result = await api.call(op, input, who);
    if (!isObject(result) || !("value" in result)) throw new Error("Cannot read " + op);
    return result.value as T;
  }
  async function staffView(who: Caller, view: string, id: string) {
    const snapshot = await read<ReturnType<typeof overview>>(who, "sandbox.overview", { view, id });
    const pages = view === "page" ? await read<{ id: string }[]>(who, "page.browse", { parent: "playbook" }) : [];
    const page =
      view === "page" && id
        ? await read<{ history: { title: string; body: string; version: number }[] } | null>(who, "page.read", {
            id,
          })
        : null;
    const revision = page?.history.at(-1);
    const held = view === "inbox" ? await read<Held[]>(who, "sandbox.held") : [];
    return {
      snapshot,
      page: revision && {
        ...revision,
        body: id === "quote" ? catalogEditor(revision.body, snapshot.currency) : revision.body,
      },
      held: held.map((h) => ({
        id: h.command.id,
        label: h.display?.text ?? h.command.input.text ?? h.command.type,
        own: h.command.actor.id === who.actor.id,
      })),
      quality: snapshot.quality,
      pages: ["playbook", ...pages.map((p) => p.id)],
    };
  }
  async function command(caller: Caller, type: string, input: object, opts: Record<string, unknown> = {}) {
    const result = await api.call(
      type,
      { id: crypto.randomUUID(), intent: { id: "reply" }, expects: {}, ...opts, input },
      caller,
    );
    if (!isObject(result) || !["accepted", "held"].includes(String(result.status))) {
      // A refusal's message is written for the person who acted; anything else stays in the log.
      if (isObject(result) && result.status === "refused" && typeof result.message === "string")
        throw new StaffNotice(result.message);
      throw new Error(type + ": operation failed");
    }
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
      return origin + "/checkout/" + crypto.randomUUID();
    },
    86400000,
  );
  const worker = await contactWorker(
    kernel,
    api,
    () => (Bun.env.SNG_CONTACT_WORKER ? configuredContactDriver(kernel.commands) : { worker: referenceWorker }),
    console.warn,
    join(folder, "worker-warning"),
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
    let index = deskIndex(space);
    if (!index.arrivals || now().getTime() - index.lastArrival >= pace) {
      await command(simulator, "sandbox.arrive", {});
      index = deskIndex(space);
    }
    wakeAt = index.lastArrival + pace;
    const policy = index.policy!;
    for (const id of index.guests) {
      const row = index.rows.get(id)!;
      if (row.state !== "waiting" || !row.sender?.startsWith("Guest · ") || row.messages.at(-1)?.kind !== "answer")
        continue;
      const expires = row.updated + policy.quietMs;
      if (now().getTime() >= expires) await command(agent, "contact.resolve", { id: row.id, timeout: true });
      else wakeAt = Math.min(wakeAt, expires);
    }
    for (const [sender, arrival] of index.active) {
      const p = visitor(arrival.index).persona;
      const row = index.rows.get(index.bySender.get(sender) ?? "");
      const messagesSoFar = row?.messages ?? [];
      const lastIn = messagesSoFar.findLast((m) => m.direction === "in");
      const lastTurn = Number(
        String(lastIn?.message ?? "0")
          .split(":")
          .at(-1)
          ?.split("-")[0],
      );
      const answered = messagesSoFar.at(-1)?.direction === "out";
      const turn = answered ? lastTurn + 1 : Math.max(lastTurn, 1);
      const previous = messagesSoFar.findLast((m) => m.direction === "out");
      if (previous?.kind === "handover" || (row?.state === "with_person" && previous?.actorKind !== "person"))
        continue;
      if (previous && now().getTime() - Date.parse(String(previous.at)) < 3000) {
        wakeAt = Math.min(wakeAt, Date.parse(String(previous.at)) + 3000);
        continue;
      }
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
    checkpointProjections(space);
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
    const index = deskIndex(space);
    return index.requests.get(index.checkouts.get(path) ?? "");
  }
  async function pay(path: string, status: "failed" | "succeeded") {
    const row = checkout(path);
    if (!row?.attempt) throw new Error("Unknown checkout.");
    await payment.receive({
      request: row.id,
      delivery: path + status,
      payment: path,
      amount: row.attempt.amount,
      currency: deskIndex(space).currency,
      status,
    });
  }
  return {
    kernel,
    api,
    read,
    staffView,
    command,
    tick,
    payment,
    get currency() {
      return deskIndex(space).currency;
    },
    checkout,
    pay,
    async close() {
      await stopDeadline();
      space.close();
    },
  };
}

export const money = (n: number, currency: string) =>
  new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "code" }).format(n / 100);
export const readable = (v: string, currency: string) =>
  v.replace(/(\d+) minor units/g, (_, n) => money(Number(n), currency));
export class StaffNotice extends Error {}
// The price sentence restates the catalog, so it is rebuilt from the catalog on save and can never disagree with it.
function priceSentence(intro: string, currency: string, amounts: number[]) {
  const head = "Quote prices in " + currency + ":";
  if (!intro.startsWith(head)) return intro;
  const end = intro.indexOf(". ", head.length);
  const rest = end < 0 ? "" : intro.slice(end + 1);
  return "Quote prices in minor units: " + amounts.map((n) => n + " minor units").join(", ") + "." + (rest || " ");
}
// The scripted worker reads the rehearsal catalog in integer units. Edit the same data as currency.
export function catalogEditor(body: string, currency: string, saving = false) {
  const split = body.indexOf("{");
  if (split < 0) throw new Error("Include the product catalog in braces.");
  const list = JSON.parse(body.slice(split));
  if (!list || Array.isArray(list) || typeof list !== "object") throw new Error("Expected a product catalog.");
  for (const key of Object.keys(list)) {
    if (saving) {
      const value = String(list[key])
        .replace(new RegExp("^" + currency + "\\s*", "i"), "")
        .replaceAll(",", "");
      if (!/^\d+(\.\d{1,2})?$/.test(value)) throw new Error("Use a currency amount for each product.");
      list[key] = Math.round(Number(value) * 100);
      if (!Number.isSafeInteger(list[key])) throw new Error("Amount is too large.");
    } else list[key] = money(list[key], currency);
  }
  const intro = body.slice(0, split);
  return (
    (saving
      ? priceSentence(intro, currency, Object.values(list) as number[]).replace(
          new RegExp(currency + "\\s*(\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?)", "gi"),
          (_, n) => Math.round(Number(n.replaceAll(",", "")) * 100) + " minor units",
        )
      : readable(intro.replace("Quote prices in minor units", "Quote prices in " + currency), currency)) +
    JSON.stringify(list, null, saving ? 0 : 2)
  );
}
