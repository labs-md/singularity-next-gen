import type { openKernel } from "@singularity/kernel";
import type { Operations } from "../interface";
import { channel } from "../connectors/channel";
import { graph, webhook } from "../connectors/whatsapp";

const files = ["APP_SECRET", "VERIFY_TOKEN", "ACCESS_TOKEN", "PHONE_NUMBER_ID"] as const;
export async function whatsapp(kernel: ReturnType<typeof openKernel>, api: Operations, env = process.env,
  warn = console.error) {
  const paths = files.map(name => env["SNG_WHATSAPP_" + name + "_FILE"]);
  if (paths.every(path => path === undefined)) return;
  try {
    const [appSecret, verifyToken, accessToken, phoneId] = await Promise.all(paths.map(async path => {
      if (!path) throw new Error();
      const value = (await Bun.file(path).text()).trim();
      if (!value) throw new Error();
      return value;
    }));
    if (!/^\d+$/.test(phoneId)) throw new Error();
    const config = { appSecret, verifyToken, accessToken, phoneId };
    const port = await channel(kernel, api, "whatsapp", graph(config), warn);
    let running = true;
    let nextWarning = 0;
    async function pump() {
      while (running) {
        try {
          const more = await port.next(() => !running);
          port.authority();
          if (more) continue;
        } catch {
          if (Date.now() >= nextWarning) {
            warn("WhatsApp connector unavailable. People must handle customers until policy and delegation are restored.");
            nextWarning = Date.now() + 86_400_000;
          }
        }
        await Bun.sleep(250);
      }
    }
    const active = pump();
    return { handle: webhook(config, port), async stop() { running = false; await active; } };
  } catch { warn("WhatsApp connector unavailable. Check the four connector files and phone number ID."); }
}
