import { isObject, kernelRecords, rebuild, type openKernel } from "@singularity/kernel";
import type { Operations } from "../../interface";
import { erp } from "../../modules";

export class PermanentCheckoutError extends Error {}
export interface Checkout { id: string; amount: number; currency: string }
export interface Notification {
  request: string; delivery: string; payment: string; amount: number; currency: string; status: "succeeded" | "failed";
}
export const paymentCap = ["payment.startcheckout", "payment.reviewcheckout", "payment.link", "payment.receive"];
export async function payments(kernel: ReturnType<typeof openKernel>, api: Operations, name: string,
  checkout: (input: Checkout) => Promise<string>, retryWindowMs: number) {
  const { space } = kernel;
  const actor = { kind: "connector", id: name } as const;
  function authority() {
    const settings = space.readLatest({ stream: "erp:currency" })[0];
    if (!settings?.intent) throw new Error("Set the currency under an accounting intent.");
    const principal = settings.principal ?? settings.actor.id;
    const cap = kernelRecords(space).delegation(name, principal)?.cap ?? [];
    if (cap.some(p => !paymentCap.includes(p)) || paymentCap.some(p => kernel.checkPermission(actor, principal, p))) {
      throw new Error("Check payment connector delegation.");
    }
    return { principal, intent: { id: settings.intent.id } };
  }
  async function command(type: string, input: unknown) {
    const { principal, intent } = authority();
    const result = await api.call(type, { id: crypto.randomUUID(), expects: {}, intent, input }, { actor, principal });
    if (!isObject(result) || result.status !== "accepted") throw new Error("Payment operation refused.");
  }
  async function link(id: string) {
    authority();
    const request = rebuild(space, erp.projections.requests).get(id);
    if (!request?.remaining) return;
    if (request.url) return request.url;
    if (request.review) return;
    const currency = rebuild(space, erp.projections.currency);
    await command("payment.startcheckout", { id });
    const attempt = rebuild(space, erp.projections.requests).get(id)!.attempt!;
    if (space.now().getTime() - Date.parse(attempt.at) >= retryWindowMs) {
      await command("payment.reviewcheckout", { id });
      return;
    }
    let url: string;
    try {
      url = await checkout({ id, amount: attempt.amount, currency });
    } catch (error) {
      if (!(error instanceof PermanentCheckoutError)) throw error;
      await command("payment.reviewcheckout", { id });
      return;
    }
    await command("payment.link", { id, url });
    return url;
  }
  const sub = await space.writeWhenFree(() => space.subscribe("payments." + name, ["payment.requested"]));
  let cursor: number | undefined;
  async function next() {
    const first = sub.next();
    if (!first) return false;
    const event = cursor === undefined ? first : sub.next(cursor) ?? first;
    // A checkout awaiting a provider retry must allow other requests to proceed.
    cursor = event.seq;
    await link((event.data as { id: string }).id);
    // Acknowledging a later event would advance the durable cursor past the pending head.
    if (first.seq === event.seq) await space.writeWhenFree(() => sub.acknowledge(event.seq));
    return true;
  }
  function recorded(delivery: string) {
    return rebuild(space, erp.projections.deliveries).has(JSON.stringify([name, delivery]));
  }
  return { link, next, authority, recorded, receive: (input: Notification) => command("payment.receive", input) };
}
