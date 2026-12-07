import { configuredCaller, runtime } from "./runtime";
import type { Caller, Operations } from "./index";

// The host authenticates the request and supplies its configured identity.
export function serveHttp(api: Operations, authenticate: (request: Request) => Caller | null, port = 0) {
  const routes = new Map(api.list().map(({ name }) => ["/" + encodeURIComponent(name), name]));
  return Bun.serve({ hostname: "localhost", port, async fetch(request) {
    const name = routes.get(new URL(request.url).pathname);
    if (!name) return Response.json({ error: "Unknown operation." }, { status: 404 });
    if (request.method !== "POST") return Response.json({ error: "Expected POST." }, { status: 405, headers: { Allow: "POST" } });
    const caller = authenticate(request);
    if (!caller) return Response.json({ error: "Unknown caller." }, { status: 401 });
    let args: unknown;
    try { args = await request.json(); }
    catch { return Response.json({ error: "Invalid JSON." }, { status: 400 }); }
    return Response.json(await api.call(name, args, caller));
  } });
}

if (import.meta.main) {
  const token = Bun.env.SNG_TOKEN;
  if (!token) throw new Error("Set SNG_TOKEN for HTTP bearer authentication.");
  const caller = configuredCaller();
  const app = runtime();
  const server = serveHttp(app.api, request =>
    request.headers.get("Authorization") === "Bearer " + token ? caller : null, Number(Bun.env.SNG_PORT ?? 3000));
  console.log("Listening on " + server.url);
}
