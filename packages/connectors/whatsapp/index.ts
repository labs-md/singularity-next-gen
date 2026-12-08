import { createHmac, timingSafeEqual } from "node:crypto";
import type { channel, Outcome, Send } from "../channel";

export interface Settings { appSecret: string; verifyToken: string; accessToken: string; phoneId: string }
type Port = Pick<Awaited<ReturnType<typeof channel>>, "inbound" | "status">;
type Message = { from?: string; from_user_id?: string; id: string; timestamp: string;
  type: string; text?: { body: string } };
type Status = { recipient_id?: string; recipient_user_id?: string; id: string; status: string;
  biz_opaque_callback_data?: string; errors?: { code: number }[] };
interface Update {
  metadata: { phone_number_id: string };
  messages?: Message[]; statuses?: Status[];
}
function reason(code: unknown, fallback: string) {
  if (code === 131047) return "window_closed";
  return Number.isSafeInteger(code) ? "api_" + code : fallback;
}
async function consume(update: Update, port: Port) {
  for (const m of update.messages ?? []) {
    const sender = m.from_user_id || m.from;
    const receivedAt = Number(m.timestamp) * 1000;
    if (!sender || !m.id || !/^\d+$/.test(m.timestamp) || !Number.isSafeInteger(receivedAt))
      throw new Error("Invalid inbound message.");
    const text = m.type === "text" && m.text?.body.trim() ? m.text.body : undefined;
    await port.inbound({ sender, receivedAt, message: m.id, text: text ?? "Unsupported message. A person must follow up.",
      ...(!text && { unsupported: true }) });
  }
  for (const s of update.statuses ?? []) {
    const sender = s.recipient_user_id || s.recipient_id;
    if (!sender || !s.id) throw new Error("Invalid delivery status.");
    if (!["sent", "delivered", "read", "failed"].includes(s.status)) continue;
    await port.status(sender, { status: s.status as Outcome["status"], external: s.id,
      ...(s.status === "failed" && { reason: reason(s.errors?.[0]?.code, "delivery_failed") }) },
    Number(s.biz_opaque_callback_data));
  }
}
export function webhook(config: Settings, port: Port) {
  return async (request: Request) => {
    const params = new URL(request.url).searchParams;
    if (request.method === "GET") {
      if (params.get("hub.mode") === "subscribe" && params.get("hub.verify_token") === config.verifyToken &&
          params.has("hub.challenge")) return new Response(params.get("hub.challenge"));
      return new Response(null, { status: 403 });
    }
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const signature = request.headers.get("X-Hub-Signature-256") ?? "";
    if (!/^sha256=[0-9a-f]{64}$/.test(signature)) return new Response(null, { status: 403 });
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = request.body?.getReader();
    if (!reader) return new Response(null, { status: 400 });
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 3 * 1024 * 1024) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      chunks.push(value);
    }
    const body = Buffer.concat(chunks);
    const digest = createHmac("sha256", config.appSecret).update(body).digest();
    if (!timingSafeEqual(digest, Buffer.from(signature.slice(7), "hex"))) return new Response(null, { status: 403 });
    try {
      const payload = JSON.parse(body.toString());
      if (payload.object !== "whatsapp_business_account") return new Response(null, { status: 400 });
      for (const entry of payload.entry) for (const change of entry.changes) {
        if (change.field === "messages" && change.value.metadata.phone_number_id === config.phoneId)
          await consume(change.value, port);
      }
      return new Response(null);
    } catch { return new Response(null, { status: 503 }); }
  };
}
export function graph(config: Settings, post: typeof fetch = fetch, now = Date.now,
  sleep: (ms: number) => Promise<void> = Bun.sleep): Send {
  // A previous process may have sent immediately before restart.
  const started = now();
  const last = new Map<string, number>();
  return async ({ sender, text, reply, lastInbound, authorize }) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const delay = (last.get(sender) ?? started) + 6000 - now();
      if (delay > 0) await sleep(delay);
      const age = now() - lastInbound();
      if (!(age >= 0 && age < 86_400_000)) return { status: "failed", reason: "window_closed" };
      authorize();
      last.set(sender, now());
      let response: Response;
      try {
        response = await post("https://graph.facebook.com/v23.0/" + config.phoneId + "/messages", {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
          headers: { Authorization: "Bearer " + config.accessToken, "Content-Type": "application/json" },
          body: JSON.stringify({ messaging_product: "whatsapp", to: sender, type: "text", text: { body: text },
            biz_opaque_callback_data: String(reply) }),
        });
      } catch { return { status: "failed", reason: "delivery_unknown" }; }
      const data = await response.json().catch(() => null);
      if (response.ok) {
        const external = data?.messages?.[0]?.id;
        if (typeof external === "string" && external) return { status: "accepted", external };
        return { status: "failed", reason: "delivery_unknown" };
      }
      const code = data?.error?.code;
      const transient = response.status >= 500 || response.status === 429 || data?.error?.is_transient === true;
      if (code === 131047 || !transient || attempt === 2)
        return { status: "failed", reason: reason(code, "http_" + response.status) };
      await sleep(6000 * 2 ** attempt);
    }
    throw new Error("Retry budget exhausted.");
  };
}
