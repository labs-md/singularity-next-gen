import type { openKernel } from "@singularity/kernel";
import type { Operations } from "../interface";
import { channel } from "../connectors/channel";
import { graph, webhook } from "../connectors/instagram";

import { tokenFile } from "./instagram-token";

const files = ["APP_SECRET", "VERIFY_TOKEN", "ACCESS_TOKEN", "ACCOUNT_ID"] as const;
export async function instagram(kernel: ReturnType<typeof openKernel>, api: Operations, env = process.env,
  warn = console.error) {
  const paths = files.map(name => env["SNG_INSTAGRAM_" + name + "_FILE"]);
  if (paths.every(path => path === undefined)) return;
  try {
    const [appSecret, verifyToken, tokenPath, account] = await Promise.all(paths.map(async (path, i) => {
      if (!path) throw new Error();
      if (files[i] === "ACCESS_TOKEN") return path;
      const value = (await Bun.file(path).text()).trim();
      if (!value) throw new Error();
      return value;
    }));
    if (!/^\d+$/.test(account)) throw new Error();
    const config = { appSecret, verifyToken, account };
    const tokens = await tokenFile(tokenPath, fetch, Date.now, warn);
    const send = graph(account, tokens.token, fetch, Date.now, Bun.sleep, warn);
    const port = await channel(kernel, api, "instagram", send, warn, account);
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
            warn("Instagram connector unavailable. People must handle customers until policy and delegation are restored.");
            nextWarning = Date.now() + 86_400_000;
          }
        }
        await Bun.sleep(250);
      }
    }
    let refreshing = tokens.refresh();
    const timer = setInterval(() => { refreshing = refreshing.then(tokens.refresh); }, 3600_000);
    const active = pump();
    return { handle: webhook(config, port, warn), async stop() {
      running = false;
      clearInterval(timer);
      await Promise.all([active, refreshing]);
    } };
  } catch { warn("Instagram connector unavailable. Check the four connector files and account ID."); }
}
