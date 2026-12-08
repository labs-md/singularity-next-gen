import { createHmac, timingSafeEqual } from "node:crypto";
import { isObject } from "@singularity/kernel";
import { PermanentCheckoutError, type Checkout, type Notification } from "../payment";

export class CheckoutConfigurationError extends Error {}
export interface Config { base: string; secret: string; signing: string }
export function recurrenteDriver(config: Config, call = fetch, now = Date.now) {
  const base = new URL(config.base);
  const encoded = config.signing.slice(6);
  const key = Buffer.from(encoded, "base64");
  if (base.protocol !== "https:" || base.search || base.hash || base.username || base.password ||
      !config.secret || !config.signing.startsWith("whsec_") || !key.length || key.toString("base64") !== encoded) {
    throw new Error("Invalid payment connector configuration.");
  }
  async function api(path: string, init: RequestInit = {}) {
    const response = await call(base.href.replace(/\/$/, "") + path, { ...init, redirect: "error",
      signal: AbortSignal.timeout(15000), headers: { "X-SECRET-KEY": config.secret, ...init.headers } });
    if (init.method === undefined && response.status === 404) return {};
    if (init.method === "POST" && [401, 403].includes(response.status)) {
      throw new CheckoutConfigurationError("Check the payment connector credentials.");
    }
    if (init.method === "POST" && response.status >= 400 && response.status < 500 &&
        response.status !== 409 && response.status !== 429) throw new PermanentCheckoutError("Checkout rejected.");
    if (!response.ok) throw new Error("Checkout API unavailable.");
    return response.json();
  }
  async function checkout({ id, amount, currency }: Checkout) {
    const data = await api("/checkouts", { method: "POST", headers: {
      "Content-Type": "application/json", "Idempotency-Key": id }, body: JSON.stringify({
      items: [{ name: "Payment", amount_in_cents: amount, currency, quantity: 1 }], metadata: { request_id: id },
    }) });
    if (!isObject(data) || typeof data.checkout_url !== "string") throw new Error("Invalid checkout response.");
    return data.checkout_url;
  }
  function verified(request: Request, bytes: Buffer, id: string) {
    const time = request.headers.get("svix-timestamp") ?? "";
    if (!id || !/^\d+$/.test(time) || Math.abs(Math.floor(now() / 1000) - Number(time)) > 300) return false;
    const digest = createHmac("sha256", key).update(id + "." + time + ".").update(bytes).digest("base64");
    return (request.headers.get("svix-signature") ?? "").split(/\s+/).some(entry => {
      const candidate = Buffer.from(entry.slice(3));
      return entry.startsWith("v1,") && candidate.length === digest.length &&
        timingSafeEqual(candidate, Buffer.from(digest));
    });
  }
  function reference(metadata: unknown) {
    if (isObject(metadata) && typeof metadata.request_id === "string") return metadata.request_id;
  }
  function webhook(receive: (input: Notification) => Promise<void>, recorded = (_delivery: string) => false) {
    return async (req: Request) => {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const delivery = req.headers.get("svix-id") ?? "";
      const reader = req.body?.getReader();
      if (!reader) return new Response(null, { status: 400 });
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > 262144) { await reader.cancel(); return new Response(null, { status: 413 }); }
        chunks.push(chunk.value);
      }
      const bytes = Buffer.concat(chunks);
      if (!verified(req, bytes, delivery)) return new Response(null, { status: 403 });
      if (recorded(delivery)) return new Response();
      let data: unknown;
      try { data = JSON.parse(bytes.toString("utf8")); } catch { return new Response(null, { status: 400 }); }
      if (!isObject(data)) return new Response(null, { status: 400 });
      if (data.event_type !== "intent.succeeded" && data.event_type !== "intent.failed") return new Response();
      const status = data.event_type === "intent.succeeded" ? "succeeded" : "failed";
      if (data.status !== status || typeof data.id !== "string" || !data.id.trim() ||
          typeof data.currency !== "string" || typeof data.amount_in_cents !== "number" ||
          !Number.isSafeInteger(data.amount_in_cents)) return new Response(null, { status: 400 });
      try {
        const details = isObject(data.checkout) ? data.checkout : {};
        let request = reference(details.metadata) ?? reference(data.metadata);
        if (request === undefined && typeof details.id === "string" && /^[a-zA-Z0-9_-]+$/.test(details.id)) {
          const result = await api("/checkouts/" + details.id);
          if (!isObject(result)) throw new Error("Invalid checkout response.");
          request = reference(result.metadata);
        }
        await receive({ delivery, payment: data.id, request: request ?? "", amount: data.amount_in_cents,
          currency: data.currency, status });
      } catch { return new Response(null, { status: 503 }); }
      return new Response();
    };
  }
  return { checkout, webhook, retryWindowMs: 24 * 60 * 60 * 1000 };
}
