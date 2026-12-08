import { createHash } from "node:crypto";
import { runtime } from "./runtime";
import type { Caller, Operations } from "./index";

const bodyLimit = 64 * 1024;
const failure = (status: number, error: string, headers?: HeadersInit) => Response.json({ error }, { status, headers });

function rateLimit(limit: number) {
  const counts = new Map<string, number>();
  let window = -1;
  return (key: string) => {
    const minute = Math.floor(performance.now() / 60000);
    if (minute !== window) {
      counts.clear();
      window = minute;
    }
    const count = counts.get(key) ?? 0;
    if (count >= limit) return false;
    counts.set(key, count + 1);
    return true;
  };
}

async function readBody(request: Request) {
  const large = () => failure(413, "Request body too large.");
  if (Number(request.headers.get("Content-Length")) > bodyLimit) return large();
  const reader = request.body?.getReader();
  if (!reader) return failure(400, "Expected JSON.");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > bodyLimit) {
        await reader.cancel();
        return large();
      }
      chunks.push(value);
    }
    return { args: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return failure(400, "Invalid JSON.");
  } finally {
    reader.releaseLock();
  }
}

export function serveHttp(api: Operations, authenticate: (request: Request) => Caller | null, port = 0,
    limits = { address: 600, token: 120 }, hostname = "localhost",
    webhooks?: ReadonlyMap<string, (request: Request) => Promise<Response>>) {
  const routes = new Map(api.list().map(({ name }) => ["/" + encodeURIComponent(name), name]));
  const allowAddress = rateLimit(limits.address);
  const allowHookFailure = rateLimit(limits.address);
  const allowToken = rateLimit(limits.token);
  // Apply the limit while streaming so every oversized request gets a JSON response.
  return Bun.serve({ hostname, port, maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    error: () => failure(500, "Internal error."),
    async fetch(request, server) {
      const hook = webhooks?.get(new URL(request.url).pathname);
      if (hook) {
        const response = await hook(request);
        // Authenticate first so a noisy shared address cannot discard signed deliveries.
        if (response.status === 403 && !allowHookFailure(server?.requestIP(request)?.address ?? "local"))
          return failure(429, "Webhook authentication rate limit exceeded.");
        return response;
      }
      if (!allowAddress(server.requestIP(request)?.address ?? "local")) return failure(429, "Address rate limit exceeded.");
      if (request.method === "GET" && new URL(request.url).pathname === "/health") {
        return new Response(null, { status: 204 });
      }
      if (!authenticate(request)) return failure(401, "Unknown caller.");
      const key = createHash("sha256").update(request.headers.get("Authorization") ?? "").digest("hex");
      if (!allowToken(key)) return failure(429, "Token rate limit exceeded.");
      const name = routes.get(new URL(request.url).pathname);
      if (!name) return failure(404, "Unknown operation.");
      if (request.method !== "POST") return failure(405, "Expected POST.", { Allow: "POST" });
      const body = await readBody(request);
      if (body instanceof Response) return body;
      // A credential can expire or be revoked while the caller is sending the body.
      const caller = authenticate(request);
      if (!caller) return failure(401, "Unknown caller.");
      return Response.json(await api.call(name, body.args, caller));
    },
  });
}

if (import.meta.main) {
  const app = runtime();
  const server = serveHttp(app.api, request => {
    const header = request.headers.get("Authorization");
    return header?.startsWith("Bearer ") ? app.authenticate(header.slice(7)) : null;
  }, Number(Bun.env.SNG_PORT ?? 3000));
  console.log("Listening on " + server.url);
}
