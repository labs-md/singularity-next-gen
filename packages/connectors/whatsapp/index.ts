import { createHash, createHmac, timingSafeEqual } from "node:crypto";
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
function identifier(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined;
}
function list(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}
async function consume(update: Update, port: Port, warn: () => void) {
  let failed = false;
  async function note(sender: string, raw: unknown, id?: string, alias?: string) {
    const message = id ?? "unsupported-" + createHash("sha256").update(JSON.stringify(raw)).digest("hex");
    await port.inbound({ sender, ...(alias && { alias }), message, receivedAt: 0, unsupported: true,
      text: "Unsupported message. A person must follow up." });
  }
  for (const raw of list(update.messages)) {
    const m = raw as Partial<Message> | null;
    const phone = identifier(m?.from);
    const sender = identifier(m?.from_user_id) ?? phone;
    if (!sender) { warn(); continue; }
    const alias = phone !== sender ? phone : undefined;
    const timestamp = identifier(m?.timestamp) ?? "";
    const receivedAt = Number(timestamp) * 1000;
    const id = identifier(m?.id);
    const text = m?.type === "text" && identifier(m.text?.body);
    try {
      if (!id || !/^\d+$/.test(timestamp) || !Number.isSafeInteger(receivedAt)) {
        await note(sender, raw, id, alias);
      } else {
        await port.inbound({ sender, ...(alias && { alias }), receivedAt, message: id,
          text: text || "Unsupported message. A person must follow up.", ...(!text && { unsupported: true }) });
      }
    } catch { failed = true; }
  }
  for (const raw of list(update.statuses)) {
    const s = raw as Partial<Status> | null;
    try {
      // A status describes a message we sent, not one from the customer: an unreadable one is reported, never
      // turned into a customer note (that would open a conversation the customer never started).
      if (!s || !identifier(s.id) || !identifier(s.status)) warn();
      else if (["sent", "delivered", "read", "failed"].includes(s.status!)) {
        await port.status({ status: s.status as Outcome["status"], external: s.id,
          ...(s.status === "failed" && { reason: reason(s.errors?.[0]?.code, "delivery_failed") }) },
        Number(identifier(s.biz_opaque_callback_data)));
      }
    } catch { failed = true; }
  }
  return !failed;
}
export function webhook(config: Settings, port: Port) {
  let reported = false;
  function warn() {
    if (!reported) console.warn("WhatsApp webhook contains an unidentifiable update.");
    reported = true;
  }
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
      let recorded = true;
      for (const entry of list(payload.entry) as { changes?: unknown }[]) {
        if (!entry?.changes) { warn(); continue; }
        for (const change of list(entry.changes) as { field?: string; value?: Update }[]) {
          if (!change?.field) { warn(); continue; }
          if (change.field !== "messages") continue;
          if (!change.value?.metadata?.phone_number_id) { warn(); continue; }
          if (change.value.metadata.phone_number_id !== config.phoneId) continue;
          if (!await consume(change.value, port, warn)) recorded = false;
        }
      }
      return new Response(null, { status: recorded ? 200 : 503 });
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
      if (!(age >= -300_000 && age < 86_400_000)) return { status: "failed", reason: "window_closed" };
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
