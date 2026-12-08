import { createHash } from "node:crypto";
import { isObject, kernelRecords, type openKernel } from "@singularity/kernel";
import type { Operations } from "../../interface";

export const channelCap = ["party.create", "conversation.open", "contact.receive", "contact.delivery"];
export interface Incoming {
  sender: string; message: string; text: string; receivedAt: number; unsupported?: boolean;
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

export async function channel(kernel: ReturnType<typeof openKernel>, api: Operations, name: string, send: Send) {
  const { space } = kernel;
  const actor = { kind: "connector", id: name } as const;
  function authority() {
    const policy = space.readLatest({ stream: "contact-policy:settings" }).at(-1);
    if (!policy?.intent) throw new Error("Missing contact policy.");
    const principal = policy.actor.id;
    const cap = kernelRecords(space).delegation(name, principal)?.cap ?? [];
    if (cap.length !== channelCap.length || channelCap.some(p => !cap.includes(p) ||
      kernel.checkPermission(actor, principal, p))) throw new Error("Invalid channel delegation.");
    return { caller: { actor, principal }, intent: { id: policy.intent.id } };
  }
  async function command(type: string, input: unknown) {
    const { caller, intent } = authority();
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
  async function inbound(message: Incoming) {
    const id = key(message.sender);
    const customer = "sender-" + id;
    await ensure("party:" + customer, "party.create", { id: customer, name: customer, kind: "person" });
    await ensure("conversation:" + id, "conversation.open", { id, party: customer });
    await command("contact.receive", { id, customer, channel: name, ...message });
  }
  const subscription = await space.writeWhenFree(() => space.subscribe("channel." + name, ["contact.replied"]));
  async function next() {
    const event = subscription.next();
    if (!event) return false;
    const { id, text } = event.data as { id: string; text: string };
    const history = () => space.read({ stream: event.stream });
    const records = history();
    const origin = records.find(e => e.type === "contact.received")?.data as
      (Incoming & { channel: string }) | undefined;
    if (origin?.channel === name) {
      authority();
      const reply = event.seq;
      const prior = records.filter(e => (e.data as { reply?: number }).reply === reply);
      if (!prior.some(e => (e.data as { status: string }).status !== "attempt")) {
        let outcome: Outcome = { status: "failed", reason: "delivery_unknown" };
        if (!origin.sender || key(origin.sender) !== id) outcome = { status: "failed", reason: "unknown_sender" };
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
    await space.writeWhenFree(() => subscription.acknowledge(event.seq));
    return true;
  }
  async function status(sender: string, outcome: Outcome, reference?: number) {
    const id = key(sender);
    const history = space.read({ stream: "contact:" + id });
    const match = history.find(e => {
      const d = e.data as { external?: string; reply?: number; status?: string };
      return d.reply && (d.external === outcome.external || (d.reply === reference && d.status === "attempt"));
    });
    if (match) {
      await command("contact.delivery", { id, reply: (match.data as { reply: number }).reply, ...outcome });
      return;
    }
    // Without a callback reference, a receipt can race the Graph response that supplies its external id.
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
