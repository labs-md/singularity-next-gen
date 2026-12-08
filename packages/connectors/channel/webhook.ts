import { createHmac, timingSafeEqual } from "node:crypto";

export function signedWebhook(config: { appSecret: string; verifyToken: string },
  consume: (payload: Record<string, unknown>) => Promise<Response>) {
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
      return await consume(payload);
    } catch { return new Response(null, { status: 503 }); }
  };
}
