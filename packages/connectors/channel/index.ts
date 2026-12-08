import { createHash } from "node:crypto";
import { isObject, kernelRecords, type openKernel } from "@singularity/kernel";
import type { Operations } from "../../interface";

export const channelCap = ["party.create", "conversation.open", "contact.receive", "contact.delivery"];
export const observedChannelCap = [...channelCap, "contact.observe", "contact.update"];
export interface Incoming {
  sender: string; alias?: string; message: string; text: string; receivedAt: number; unsupported?: boolean;
}
export interface Outcome {
  status: "accepted" | "echoed" | "sent" | "delivered" | "read" | "failed";
  external?: string; reason?: string; customerMustWrite?: boolean;
}
export interface Dispatch {
  sender: string; text: string; reply: number; lastInbound: (normalize?: (value: number) => number) => number;
  actorKind?: string;
  authorize: () => void;
}
export type Send = (dispatch: Dispatch) => Promise<Outcome>;

export function channelConversationId(name: string, sender: string, account?: string) {
  return createHash("sha256").update(JSON.stringify(account ? [name, account, sender] : [name, sender])).digest("hex");
}

export async function channel(kernel: ReturnType<typeof openKernel>, api: Operations, name: string, send: Send,
  warn = console.error, account?: string) {
  const { space } = kernel;
  const actor = { kind: "connector", id: name } as const;
  let warnedBroad = false;
  const capabilities = account ? observedChannelCap : channelCap;
  function authority(required = capabilities) {
    const policy = space.readLatest({ stream: "contact-policy:settings" }).at(-1);
    if (!policy?.intent) throw new Error("Missing contact policy.");
    const principal = policy.actor.id;
    const cap = kernelRecords(space).delegation(name, principal)?.cap ?? [];
    const broad = cap.some(p => !capabilities.includes(p));
    if (broad && !warnedBroad) warn("Narrow the " + name + " connector delegation to " + capabilities.join(", ") + ".");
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
    return channelConversationId(name, sender, account);
  }
  async function ensure(stream: string, type: string, input: unknown) {
    if (space.streamVersion(stream)) return;
    try { await command(type, input); }
    catch (error) {
      // Another signed batch for this sender can create the same record while intake waits for SQLite.
      if (!space.streamVersion(stream)) throw error;
    }
  }
  async function receive(message: Incoming, observed = false) {
    authority();
    const identities = [...space.eventsOfType("contact.received"), ...space.eventsOfType("contact.senderlinked")];
    const known = identities.find(e => {
      if (e.actor.id !== name || e.actor.kind !== "connector") return false;
      const d = e.data as Incoming & { channel: string; account?: string };
      const identifiers = [d.sender, d.alias].filter(Boolean);
      return d.account === account && d.channel === name &&
        (identifiers.includes(message.sender) || identifiers.includes(message.alias));
    });
    const sender = known ? (known.data as Incoming).sender : message.sender;
    const alias = [message.sender, message.alias].find(identifier => identifier && identifier !== sender);
    const id = key(sender);
    const customer = "sender-" + id;
    await ensure("party:" + customer, "party.create", { id: customer, name: customer, kind: "person" });
    await ensure("conversation:" + id, "conversation.open", { id, party: customer });
    await command(observed ? "contact.observe" : "contact.receive", { id, customer, channel: name, ...message,
      sender, ...(account && { account }), ...(alias && { alias }) });
  }
  let intake = Promise.resolve();
  function inbound(message: Incoming) {
    const recorded = intake.then(() => receive(message));
    intake = recorded.catch(() => {});
    return recorded;
  }
  const subscriber = ["channel", name, account].filter(Boolean).join(".");
  const subscription = await space.writeWhenFree(() => space.subscribe(subscriber, ["contact.replied"]));
  // Serialize echoes and sends for one conversation so the acceptance is durable before matching its echo.
  const turns = new Map<string, Promise<void>>();
  const observing = new Map<string, number>();
  async function turn(stream: string, run: () => Promise<void>) {
    const task = (turns.get(stream) ?? Promise.resolve()).catch(() => {}).then(run);
    turns.set(stream, task);
    try { await task; } finally { if (turns.get(stream) === task) turns.delete(stream); }
  }
  function uncertainReply(stream: string, message: Incoming) {
    const now = space.now().getTime();
    const candidates = new Map<number, { attemptedAt?: number; unknown?: boolean }>();
    for (const event of space.read({ stream })) {
      const d = event.data as { reply?: number; text?: string; status?: string; reason?: string };
      if (event.type === "contact.replied" && d.text === message.text) candidates.set(event.seq, {});
      if (!d.reply || !d.status) continue;
      const candidate = candidates.get(d.reply);
      if (!candidate) continue;
      if (d.status === "attempt") candidate.attemptedAt = Date.parse(event.at);
      else if (d.reason === "delivery_unknown") candidate.unknown = true;
      else candidates.delete(d.reply);
    }
    for (const [reply, { attemptedAt, unknown }] of candidates) {
      if (!unknown || attemptedAt === undefined) continue;
      const age = now - attemptedAt;
      if (age >= 0 && age <= 86_400_000 && message.receivedAt >= attemptedAt - 300_000) return reply;
    }
  }
  async function observed(message: Incoming) {
    const stream = "contact:" + key(message.sender);
    authority();
    const records = space.read({ stream });
    if (records.some(e => e.type === "contact.observed" && (e.data as Incoming).message === message.message)) return;
    const receipt = { status: "echoed", external: message.message } as const;
    if (records.some(e => e.type === "contact.deliveryrecorded" && (e.data as Outcome).external === message.message)) {
      await status(receipt, undefined, message.sender);
      return;
    }
    observing.set(stream, (observing.get(stream) ?? 0) + 1);
    await turn(stream, async () => {
      try {
        const reference = uncertainReply(stream, message);
        if (!await status(receipt, reference, message.sender))
          await receive(message, true);
      } finally {
        const remaining = observing.get(stream)! - 1;
        if (remaining) observing.set(stream, remaining);
        else observing.delete(stream);
      }
    });
  }
  type Reply = NonNullable<ReturnType<typeof subscription.next>>;
  async function dispatch(event: Reply) {
    const { id, text } = event.data as { id: string; text: string };
    const history = () => space.read({ stream: event.stream });
    const records = history();
    const origin = records.find(e => e.type === "contact.received" || e.type === "contact.observed")?.data as
      (Incoming & { channel: string; account?: string }) | undefined;
    if (origin?.channel === name && origin.account === account) {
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
          const lastInbound = (normalize = (value: number) => value) => history().reduce((latest, e) => {
            const d = e.data as Incoming;
            if (e.type !== "contact.received" || e.actor.id !== name || d.sender !== origin.sender) return latest;
            const at = normalize(d.receivedAt);
            return Number.isNaN(latest) ? at : Math.max(latest, at);
          }, -Infinity);
          const superseded = () => event.actor.kind === "agent" && (observing.has(event.stream) ||
            history().some(e => e.seq > reply && (e.type === "contact.observed" || (!!account && e.type === "contact.taken"))));
          const authorize = () => {
            authority();
            if (superseded()) throw new Error("Reply superseded.");
          };
          try { outcome = await send({ sender: origin.sender, text, reply, lastInbound, authorize,
            actorKind: event.actor.kind }); }
          catch (error) {
            if (!superseded()) throw error;
            outcome = { status: "failed", reason: "person_answered" };
          }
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
      const task = turn(event.stream, () => dispatch(event)).then(() => { finished.add(event.seq); })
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
  async function status(outcome: Outcome, reference?: number, sender?: string) {
    const history = ["contact.deliveryrecorded", "contact.delivered", "contact.undelivered"]
      .flatMap(type => space.eventsOfType(type)).filter(e => e.actor.kind === "connector" && e.actor.id === name);
    const scoped = sender ? history.filter(e => e.stream === "contact:" + key(sender)) : history;
    const byId = scoped.find(e => outcome.external && (e.data as Outcome).external === outcome.external);
    const match = byId ?? scoped.find(e => {
      const d = e.data as { external?: string; reply?: number; status?: string };
      return d.reply && d.reply === reference && d.status === "attempt";
    });
    if (match) {
      const { id } = match.data as { id: string };
      await command("contact.delivery", { id, reply: (match.data as { reply: number }).reply, ...outcome });
      return true;
    }
    // A receipt can arrive before the provider returns its message id.
    const pending = new Set<number>();
    for (const event of scoped) {
      const d = event.data as { reply?: number; status?: string };
      if (!d.reply) continue;
      if (d.status === "attempt") pending.add(d.reply);
      else pending.delete(d.reply);
    }
    if (pending.size) throw new Error("Waiting for the provider message id.");
  }
  async function update(sender: string, message: string, action: "edit" | "retract" | "reaction",
    value: string, revision: number) {
    await command("contact.update", { id: key(sender), message, action, value, revision });
  }
  return { inbound, observed, next, status, authority, update };
}
