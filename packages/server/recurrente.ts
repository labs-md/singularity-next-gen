import type { openKernel } from "@singularity/kernel";
import type { Operations } from "../interface";
import { payments } from "../connectors/payment";
import { recurrenteDriver } from "../connectors/recurrente";

export async function recurrente(kernel: ReturnType<typeof openKernel>, api: Operations,
  env = process.env, warn = console.error, call = fetch) {
  const paths = ["BASE_URL", "SECRET_KEY", "WEBHOOK_SECRET"].map(name => env["SNG_RECURRENTE_" + name + "_FILE"]);
  if (paths.every(path => path === undefined)) return;
  try {
    const [base, secret, signing] = await Promise.all(paths.map(async path => {
      if (!path) throw new Error();
      return (await Bun.file(path).text()).trim();
    }));
    const driver = recurrenteDriver({ base, secret, signing }, call);
    const port = await payments(kernel, api, "recurrente", driver.checkout, driver.retryWindowMs);
    let running = true;
    async function pump() {
      let reported = false;
      while (running) {
        try {
          port.authority();
          const more = await port.next();
          if (more) continue;
          reported = false;
        } catch {
          if (!reported) warn("Payment connector unavailable. Check the accounting intent, delegation and checkout API.");
          reported = true;
          await Bun.sleep(1000);
        }
        if (running) await Bun.sleep(250);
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
    return { handle, async stop() { running = false; await active; } };
  } catch { warn("Payment connector unavailable. Check the three Recurrente configuration files."); }
}
