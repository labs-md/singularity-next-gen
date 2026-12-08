import { isObject } from "@singularity/kernel";
import type { channel, Send } from "../channel";
import { signedWebhook } from "../channel/webhook";

type Port = Pick<Awaited<ReturnType<typeof channel>>, "inbound" | "observed" | "status" | "update">;
type Settings = { account: string; appSecret: string; verifyToken: string };
const day = 86_400_000;
const note = "Unsupported message. A person must follow up.";
function id(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing identifier.");
  return value;
}
function timestamp(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid timestamp.");
  return value;
}
// Normalize before comparing inbound messages so a seconds value can follow a milliseconds value.
function milliseconds(value: number) {
  return value >= Date.UTC(2010, 0, 1) / 1000 && value < 10_000_000_000 ? value * 1000 : value;
}
async function record(raw: unknown, account: string, port: Port) {
  if (!isObject(raw) || !isObject(raw.sender) || !isObject(raw.recipient)) throw new Error("Invalid envelope.");
  const fromBusiness = raw.sender.id === account;
  if (!fromBusiness && raw.recipient.id !== account) throw new Error("Unexpected account.");
  const sender = id(fromBusiness ? raw.recipient.id : raw.sender.id);
  const receivedAt = milliseconds(timestamp(raw.timestamp));
  if (isObject(raw.read)) {
    await port.status({ status: "read", external: id(raw.read.mid) }, undefined, sender);
    return;
  }
  if (isObject(raw.message_edit)) {
    const edit = raw.message_edit;
    await port.update(sender, id(edit.mid), "edit", id(edit.text), timestamp(edit.num_edit));
    return;
  }
  if (isObject(raw.reaction)) {
    const reaction = raw.reaction;
    const value = reaction.action === "unreact" ? "" : id(reaction.emoji ?? reaction.reaction);
    await port.update(sender, id(reaction.mid), "reaction", value, receivedAt);
    return;
  }
  const m = raw.message;
  if (!isObject(m)) throw new Error("Missing message.");
  const message = id(m.mid);
  if (m.is_deleted) {
    await port.update(sender, message, "retract", "", receivedAt);
    return;
  }
  const supported = !m.attachments && !m.is_unsupported && typeof m.text === "string" && m.text.trim();
  const text = supported ? String(m.text) : note;
  if (fromBusiness) {
    if (!m.is_echo) throw new Error("Expected echo.");
    await port.observed({ sender, message, receivedAt, text });
  } else {
    await port.inbound({ sender, message, receivedAt, text, ...(!supported && { unsupported: true }) });
  }
}
export function webhook(config: Settings, port: Port, warn = console.warn) {
  let reported = false;
  let wrongAccount = false;
  return signedWebhook(config, async payload => {
    if (payload.object !== "instagram" || !Array.isArray(payload.entry)) return new Response(null, { status: 400 });
    let failed = false;
    for (const entry of payload.entry) {
      if (!isObject(entry) || !Array.isArray(entry.messaging)) { failed = true; continue; }
      if (entry.id !== config.account) {
        if (!wrongAccount) warn("Instagram webhook account differs from configuration. Check the subscription.");
        wrongAccount = true;
        continue;
      }
      for (const raw of entry.messaging) {
        try { await record(raw, config.account, port); }
        catch { failed = true; }
      }
    }
    if (failed && !reported) warn("Instagram webhook could not be recorded. Check the subscription and human inbox.");
    reported = failed;
    return new Response(null, { status: failed ? 503 : 200 });
  });
}
function failure(code: number, sub: number) {
  if (code === 190) return "invalid_token";
  if (code === 10 && [2534022, 2018278].includes(sub)) return "window_closed";
  if (code === 551 || (code === 200 && sub === 1545041)) return "recipient_unavailable";
  if (code === 10 && [2534037, 2018300].includes(sub)) return "not_thread_owner";
  if (code === 200 && sub === 2534041) return "configuration_error";
  return "delivery_failed";
}
function windowTimestamp(value: number, now: number) {
  if (value === -Infinity) return value;
  const at = milliseconds(value);
  return Number.isSafeInteger(at) && at >= Date.UTC(2010, 0, 1) && at <= now + 300_000 ? at : NaN;
}
type Post = (url: string, init: RequestInit) => Promise<Response>;
export function graph(account: string, token: () => string, post: Post = fetch, now = Date.now,
  sleep: (ms: number) => Promise<void> = Bun.sleep, warn = console.error): Send {
  let warned = false;
  let timestampReported = false;
  let nextTokenReport = -Infinity;
  return async ({ sender, text, lastInbound, actorKind, authorize }) => {
    if (Buffer.byteLength(text) > 1000) return { status: "failed", reason: "too_long" };
    for (let attempt = 0; ; attempt++) {
      const current = now();
      const normalize = (value: number) => windowTimestamp(value, current);
      const age = current - normalize(lastInbound(normalize));
      if (Number.isNaN(age)) {
        if (!timestampReported) warn("Instagram webhook timestamp is implausible. Check units and the service clock.");
        timestampReported = true;
        return { status: "failed", reason: "invalid_timestamp" };
      }
      const tagged = age >= day && age < 7 * day && actorKind === "person";
      if (age >= day && !tagged)
        return { status: "failed", reason: "window_closed", ...(age >= 7 * day && { customerMustWrite: true }) };
      authorize();
      try {
        const res = await post("https://graph.instagram.com/v27.0/" + account + "/messages", {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
          headers: { Authorization: "Bearer " + token(), "Content-Type": "application/json" },
          body: JSON.stringify({ recipient: { id: sender }, message: { text },
            ...(tagged && { messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" }) }),
        });
        const data = await res.json().catch(() => null);
        if (res.ok) return { status: "accepted", external: id(data?.message_id) };
        const code = data?.error?.code;
        if (res.status === 429 || [4, 17, 32, 613].includes(code)) {
          if (attempt === 2) return { status: "failed", reason: "rate_limited" };
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        const reason = failure(code, data?.error?.error_subcode);
        if (reason === "invalid_token" && now() >= nextTokenReport) {
          nextTokenReport = now() + day;
          warn("Instagram access token is invalid or revoked. Restore access and handle customers in the inbox.");
        }
        if (reason === "configuration_error" && !warned) {
          warned = true;
          warn("Instagram message access disabled. Restore access and handle customers in the inbox.");
        }
        return { status: "failed", reason };
      } catch { return { status: "failed", reason: "delivery_unknown" }; }
    }
  };
}
