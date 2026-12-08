import type { openKernel } from "@singularity/kernel";
import type { Operations } from "../interface";
import { payments } from "../connectors/payment";
import { CheckoutConfigurationError, recurrenteDriver } from "../connectors/recurrente";
import { setTimeout as delay } from "node:timers/promises";

function wait(ms: number, signal: AbortSignal) {
  return delay(ms, undefined, { signal }).catch(error => {
    if (!signal.aborted) throw error;
  });
}

export async function recurrente(kernel: ReturnType<typeof openKernel>, api: Operations,
  env = process.env, warn = console.error, call = fetch, sleep = wait) {
  const paths = ["BASE_URL", "SECRET_KEY", "WEBHOOK_SECRET"].map(name => env["SNG_RECURRENTE_" + name + "_FILE"]);
  if (paths.every(path => path === undefined)) return;
  try {
    const [base, secret, signing] = await Promise.all(paths.map(async path => {
      if (!path) throw new Error();
      return (await Bun.file(path).text()).trim();
    }));
    const driver = recurrenteDriver({ base, secret, signing }, call);
    const port = await payments(kernel, api, "recurrente", driver.checkout, driver.retryWindowMs);
    const stop = new AbortController();
    async function pump() {
      const reported = new Set<string>();
      let backoff = 1250;
      while (!stop.signal.aborted) {
        try {
          port.authority();
          const more = await port.next();
          if (more) continue;
          reported.clear();
          backoff = 1250;
        } catch (error) {
          const message = error instanceof CheckoutConfigurationError ? error.message :
            "Payment connector unavailable. Check the accounting intent, delegation and checkout API.";
          if (!reported.has(message)) warn(message);
          reported.add(message);
          await sleep(backoff, stop.signal);
          backoff = Math.min(300_000, backoff * 2);
          continue;
        }
        await sleep(250, stop.signal);
      }
    }
    const active = pump();
    const webhook = driver.webhook(port.receive, port.recorded);
    let webhookWarning = false;
    async function handle(request: Request) {
      const response = await webhook(request);
      if (response.status === 503 && !webhookWarning) {
        warn("Payment notification unavailable. Check the accounting intent, delegation and checkout API.");
        webhookWarning = true;
      }
      if (response.ok) webhookWarning = false;
      return response;
    }
    return { handle, async stop() { stop.abort(); await active; } };
  } catch { warn("Payment connector unavailable. Check the three Recurrente configuration files."); }
}
