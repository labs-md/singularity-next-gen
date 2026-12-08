import { contactWorker } from "./contact-worker";
import { instagram } from "./instagram";
import { whatsapp } from "./whatsapp";
import { recurrente } from "./recurrente";
import { join } from "node:path";
import { contactGrader } from "./contact-grader";
import { contactDeadline } from "./contact-deadline";
import { runtime } from "../interface/runtime";
import { serveHttp } from "../interface/http";
import { accessSpace, backup, checkIdentity, expectedId, initialize, lockSpace, restore } from "./storage";

async function serve(dir: string, args: string[]) {
  const port = process.env.SNG_PORT ?? "3000";
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error("SNG_PORT must be an integer from 0 to 65535.");
  const bind = process.env.SNG_BIND ?? "localhost";
  if (!["localhost", "127.0.0.1", "::1"].includes(bind)) throw new Error("SNG_BIND must be a loopback address.");
  const lock = lockSpace(dir);
  try {
    const path = join(dir, "space.db");
    checkIdentity(path, expectedId(lock));
    const app = runtime(path);
    try {
      // Other processes (the command line, for example) may write to the same space. Every write the
      // service makes waits for the lock instead of failing.
      const space = app.kernel.space;
      const stopping = new AbortController();
      const gates = await space.writeWhenFree(() => space.subscribe("server.gates", ["gate.held"]),
        { timeoutMs: 30_000, signal: stopping.signal });
      const deadline = contactDeadline(app.kernel, app.api, process.env.SNG_CONTACT_INTERVAL_MS);
      const worker = await contactWorker(app.kernel, app.api, undefined, console.warn, join(dir, "contact-worker-warning"));
      const connector = await whatsapp(app.kernel, app.api);
      const payment = await recurrente(app.kernel, app.api);
      const direct = await instagram(app.kernel, app.api);
      const hooks = new Map<string, (request: Request) => Promise<Response>>();
      if (connector) hooks.set("/connectors/whatsapp/webhook", connector.handle);
      if (direct) hooks.set("/connectors/instagram/webhook", direct.handle);
      if (payment) hooks.set("/connectors/recurrente/webhook", payment.handle);
      const server = serveHttp(app.api, request => {
        const auth = request.headers.get("Authorization");
        return auth?.startsWith("Bearer ") ? app.authenticate(auth.slice(7)) : null;
      }, Number(port), undefined, bind, hooks);
      // Deliver a durable notification for each command awaiting approval.
      // The sequence lets a log consumer deduplicate after a restart.
      const stopWorker = worker.start();
      const stopDeadline = deadline.start();
      const stopGrader = contactGrader(app.kernel, app.api, process.env.SNG_CONTACT_GRADER_RECORDINGS, args).start();
      let running = true;
      const stop = () => { running = false; stopping.abort(); void stopWorker(); void stopDeadline(); void stopGrader(); };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
      console.log("Listening on " + server.url);
      try {
        while (running) {
          const next = gates.next();
          if (next) {
            await new Promise<void>((resolve, reject) => process.stdout.write(
              JSON.stringify({ type: next.type, seq: next.seq }) + "\n", err => err ? reject(err) : resolve()));
            // Wait without limit for the lock, but stop waiting when the service is told to stop. An
            // unacknowledged notification is delivered again after the restart.
            try { await space.writeWhenFree(() => gates.acknowledge(next.seq), { signal: stopping.signal }); }
            catch (error) { if (stopping.signal.aborted) break; throw error; }
          } else {
            await Bun.sleep(100);
          }
        }
      } finally {
        process.off("SIGTERM", stop);
        process.off("SIGINT", stop);
        await Promise.all([stopWorker(), stopDeadline(), stopGrader(), connector?.stop(), direct?.stop(), payment?.stop(), server.stop()]);
      }
    } finally { app.close(); }
  } finally { lock.close(); }
}

async function main() {
  process.umask(0o077);
  const [command, directory, arg, ...extra] = process.argv.slice(2);
  const dir = directory ?? (command === "serve" ? process.env.SNG_DATA_DIR : undefined);
  if (dir && command === "serve") return serve(dir, process.argv.slice(4));
  if (dir && !extra.length) {
    if (command === "init" && !arg) return initialize(dir);
    if (command === "backup" && arg) return backup(dir, arg);
    if (command === "restore" && arg) return restore(dir, arg);
    if (command === "bootstrap" && arg) {
      const path = join(dir, "space.db");
      const guard = accessSpace(dir);
      try {
        const app = runtime(path);
        try { app.kernel.bootstrap(arg); } finally { app.close(); }
      } finally { guard.close(); }
      return;
    }
  }
  throw new Error("Usage: service init|serve DIR, bootstrap DIR OWNER, or backup|restore DIR BACKUP");
}
if (import.meta.main) {
  try { await main(); } catch (error) {
    console.error(error instanceof Error ? error.message : "Service failed.");
    process.exitCode = 1;
  }
}
