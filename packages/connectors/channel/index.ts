import { createHash } from "node:crypto";
import { isObject, kernelRecords, type openKernel } from "@singularity/kernel";
import type { Operations } from "../../interface";

export const channelCap = ["party.create", "conversation.open", "contact.receive", "contact.delivery"];
export interface Incoming {
  sender: string; alias?: string; message: string; text: string; receivedAt: number; unsupported?: boolean;
}
export interface Outcome {
  status: "accepted" | "sent" | "delivered" | "read" | "failed";
  external?: string; reason?: string;
}
export interface Dispatch {
  sender: string; text: string; reply: number; lastInbound: () => number;
  authorize: () => void;
}
export type Send = (dispatch: Dispatch) => Promise<Outcome>;

export async function channel(kernel: ReturnType<typeof openKernel>, api: Operations, name: string, send: Send,
  warn = console.error) {
  const { space } = kernel;
  const actor = { kind: "connector", id: name } as const;
  let warnedBroad = false;
  function authority(required = channelCap) {
    const policy = space.readLatest({ stream: "contact-policy:settings" }).at(-1);
    if (!policy?.intent) throw new Error("Missing contact policy.");
    const principal = policy.actor.id;
    const cap = kernelRecords(space).delegation(name, principal)?.cap ?? [];
    const broad = cap.some(p => !channelCap.includes(p));
    if (broad && !warnedBroad) warn("Narrow the " + name + " connector delegation to " + channelCap.join(", ") + ".");
    warnedBroad = broad;
    const denied = required.some(p => kernel.checkPermission(actor, principal, p) !== undefined);
    if (denied) throw new Error("Invalid channel delegation.");
    return { caller: { actor, principal }, intent: { id: policy.intent.id } };
  }
  async function command(type: string, input: unknown) {
    const { caller, intent } = authority([type]);
    const result = await api.call(type, { id: crypto.randomUUID(), expects: {}, intent, input }, caller);
    if (!isObject(result) || result.status !== "accepted") throw new Error("Channel operation refused.");
  }
  function key(sender: string) {
    return createHash("sha256").update(JSON.stringify([name, sender])).digest("hex");
  }
  async function ensure(stream: string, type: string, input: unknown) {
    if (space.streamVersion(stream)) return;
    try { await command(type, input); }
    catch (error) {
      // Another signed batch for this sender can create the same record while intake waits for SQLite.
      if (!space.streamVersion(stream)) throw error;
    }
  }
  async function receive(message: Incoming) {
    authority();
    const identities = [...space.eventsOfType("contact.received"), ...space.eventsOfType("contact.senderlinked")];
    const known = identities.find(e => {
      if (e.actor.id !== name || e.actor.kind !== "connector") return false;
      const d = e.data as Incoming & { channel: string };
      const identifiers = [d.sender, d.alias].filter(Boolean);
      return d.channel === name && (identifiers.includes(message.sender) || identifiers.includes(message.alias));
    });
    const sender = known ? (known.data as Incoming).sender : message.sender;
    const alias = [message.sender, message.alias].find(identifier => identifier && identifier !== sender);
    const id = key(sender);
    const customer = "sender-" + id;
    await ensure("party:" + customer, "party.create", { id: customer, name: customer, kind: "person" });
    await ensure("conversation:" + id, "conversation.open", { id, party: customer });
    await command("contact.receive", { id, customer, channel: name, ...message, sender, ...(alias && { alias }) });
  }
  let intake = Promise.resolve();
  function inbound(message: Incoming) {
    const recorded = intake.then(() => receive(message));
    intake = recorded.catch(() => {});
    return recorded;
  }
  const subscription = await space.writeWhenFree(() => space.subscribe("channel." + name, ["contact.replied"]));
  type Reply = NonNullable<ReturnType<typeof subscription.next>>;
  async function dispatch(event: Reply) {
    const { id, text } = event.data as { id: string; text: string };
    const history = () => space.read({ stream: event.stream });
    const records = history();
    const origin = records.find(e => e.type === "contact.received")?.data as
      (Incoming & { channel: string }) | undefined;
    if (origin?.channel === name) {
      const reply = event.seq;
      const prior = records.filter(e => (e.data as { reply?: number }).reply === reply);
      if (!prior.some(e => (e.data as { status: string }).status !== "attempt")) {
        let outcome: Outcome = { status: "failed", reason: "delivery_unknown" };
        let authorized = true;
        try { authority(); } catch { authorized = false; }
        if (!authorized) outcome = { status: "failed", reason: "delegation_unavailable" };
        else if (!origin.sender || key(origin.sender) !== id) outcome = { status: "failed", reason: "unknown_sender" };
        else if (!prior.length) {
          await command("contact.delivery", { id, reply, status: "attempt" });
          const lastInbound = () => history().reduce((latest, e) => {
            const d = e.data as Incoming;
            return e.type === "contact.received" && e.actor.id === name && d.sender === origin.sender
              ? Math.max(latest, d.receivedAt) : latest;
          }, -Infinity);
          outcome = await send({ sender: origin.sender, text, reply, lastInbound, authorize: authority });
        }
        await command("contact.delivery", { id, reply, ...outcome });
      }
    }
  }
  async function next(stopped = () => false) {
    const first = subscription.next();
    if (!first) return false;
    const active = new Map<string, Promise<void>>();
    const finished = new Set<number>();
    let failure: unknown;
    let cursor = first.seq - 1;
    const waiting: Reply[] = [];
    function launch(event: Reply) {
      const task = dispatch(event).then(() => { finished.add(event.seq); })
        .catch(error => { failure = error; }).finally(() => { active.delete(event.stream); });
      active.set(event.stream, task);
    }
    try {
      do {
        let event;
        while (!stopped() && (event = subscription.next(cursor))) {
          waiting.push(event);
          cursor = event.seq;
        }
        // Only one reply per conversation is in flight. Other conversations may overtake it.
        for (let i = 0; i < waiting.length;) {
          const item = waiting[i];
          if (active.has(item.stream)) i++;
          else { waiting.splice(i, 1); launch(item); }
        }
        if (active.size) await Promise.race([...active.values(), Bun.sleep(250)]);
        if (failure) throw failure;
        // A restart must see every unfinished reply, including one overtaken by a later send.
        while ((event = subscription.next()) && finished.has(event.seq)) {
          const seq = event.seq;
          await space.writeWhenFree(() => subscription.acknowledge(seq));
          finished.delete(seq);
        }
      } while (!stopped() && (active.size || waiting.length || finished.size));
    } finally { await Promise.all(active.values()); }
    return true;
  }
  async function status(outcome: Outcome, reference?: number) {
    const history = ["contact.deliveryrecorded", "contact.delivered", "contact.undelivered"]
      .flatMap(type => space.eventsOfType(type)).filter(e => e.actor.kind === "connector" && e.actor.id === name);
    const match = history.find(e => {
      const d = e.data as { external?: string; reply?: number; status?: string };
      const sameMessage = outcome.external && d.external === outcome.external;
      return d.reply && (sameMessage || (d.reply === reference && d.status === "attempt"));
    });
    if (match) {
      const { id } = match.data as { id: string };
      await command("contact.delivery", { id, reply: (match.data as { reply: number }).reply, ...outcome });
      return;
    }
    // A receipt can arrive before the provider returns its message id.
    const pending = new Set<number>();
    for (const event of history) {
      const d = event.data as { reply?: number; status?: string };
      if (!d.reply) continue;
      if (d.status === "attempt") pending.add(d.reply);
      else pending.delete(d.reply);
    }
    if (pending.size) throw new Error("Waiting for the provider message id.");
  }
  return { inbound, next, status, authority };
}
