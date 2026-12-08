import { open, readFile, rename, rm } from "node:fs/promises";

const day = 86_400_000;
interface Token { token: string; issuedAt: number; expiresAt: number; lastFailureAt?: number }
function valid(value: Token) {
  return typeof value.token === "string" && value.token.trim() && Number.isSafeInteger(value.issuedAt) &&
    Number.isSafeInteger(value.expiresAt) && value.issuedAt < value.expiresAt &&
    (value.lastFailureAt === undefined || Number.isSafeInteger(value.lastFailureAt));
}
async function replace(path: string, value: Token) {
  const temp = path + "." + crypto.randomUUID();
  const file = await open(temp, "wx", 0o600);
  try {
    try { await file.writeFile(JSON.stringify(value)); await file.sync(); }
    finally { await file.close(); }
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}
export async function tokenFile(path: string, request = fetch, now = Date.now, warn = console.error) {
  let current: Token = JSON.parse(await readFile(path, "utf8"));
  if (!current || !valid(current)) throw new Error("Invalid Instagram token file.");
  let reportAfter = (current.lastFailureAt ?? -day) + day;
  async function refresh() {
    const at = now();
    try {
      if (at >= current.expiresAt || at < current.issuedAt) throw new Error();
      if (at - current.issuedAt < day || current.expiresAt - at > 10 * day) return;
      const url = new URL("https://graph.instagram.com/refresh_access_token");
      url.searchParams.set("grant_type", "ig_refresh_token");
      url.searchParams.set("access_token", current.token);
      const response = await request(url, { redirect: "error", signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error();
      const data = await response.json();
      const next = { token: data.access_token, issuedAt: at, expiresAt: at + data.expires_in * 1000 };
      if (!valid(next)) throw new Error();
      await replace(path, next);
      current = next;
    } catch {
      if (at >= reportAfter) {
        reportAfter = at + day;
        warn("Instagram token refresh failed. Check expiry and restore access.");
        // Keep the daily alert budget on restart when the token directory is writable.
        current = { ...current, lastFailureAt: at };
        await replace(path, current).catch(() => {});
      }
    }
  }
  return { refresh, token: () => current.token };
}
