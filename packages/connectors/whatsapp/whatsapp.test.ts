import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKernel } from "@singularity/kernel";
import { operations } from "../../interface";
import { contact, crm, knowledge, work } from "../../modules";
import { serveHttp } from "../../interface/http";
import { whatsapp } from "../../server/whatsapp";
import { channel, channelCap } from "../channel";
import { graph, webhook } from "./index";

// Hand-written Cloud API webhook fixtures. All identifiers, message content and credentials are synthetic.
const config = { appSecret: "fixture-secret", accessToken: "fixture-access", verifyToken: "fixture-verify", phoneId: "42" };
const message = { from: "100000", id: "wamid.in", timestamp: "1700000000", type: "text", text: { body: "fixture body" } };
const initial = Number(message.timestamp) * 1000;
function batch(...updates: object[]) {
  return JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "account", changes: updates.map(update =>
    ({ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: "42" }, ...update } })) }] });
}
function sign(body: string) { return "sha256=" + createHmac("sha256", config.appSecret).update(body).digest("hex"); }
let dir: string, clock: number, kernel: ReturnType<typeof openKernel>, port: Awaited<ReturnType<typeof channel>>;
let calls: number[], respond: () => Response;
async function open() {
  kernel = openKernel(join(dir, "space.db"), [contact, crm, knowledge, work], { clock: () => new Date(clock) });
  const fake = async (url: string, init: RequestInit) => {
    expect(String(url)).toEndWith("/42/messages");
    expect(init.headers).toMatchObject({ Authorization: "Bearer " + config.accessToken });
    expect(JSON.parse(String(init.body))).toMatchObject({ to: message.from, text: { body: "reply text" } });
    calls.push(clock);
    return respond();
  };
  port = await channel(kernel, operations(kernel), "whatsapp", graph(config, fake as typeof fetch,
    () => clock, async ms => { clock += ms; }));
}
async function accepted(type: string, input: unknown) {
  const result = await kernel.intake({ id: crypto.randomUUID(), type, actor: { id: "owner", kind: "person" },
    principal: null, intent: { id: "help" }, expects: {}, input });
  expect(result).toMatchObject({ status: "accepted" });
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "channel-"));
  clock = initial;
  calls = [];
  respond = () => Response.json({ messages: [{ id: "wamid.out" }] });
  await open();
  kernel.bootstrap("owner");
  await accepted("intent.set", { id: "help", goal: "Help", why: "Support", check: "Review", owner: "owner",
    whatWouldChange: "Needs" });
  await accepted("identity.register", { id: "worker", kind: "agent" });
  await accepted("identity.register", { id: "whatsapp", kind: "connector" });
  await accepted("delegation.grant", { agent: "whatsapp", principal: "owner", cap: channelCap });
  await accepted("seat.create", { id: "desk", holder: "worker", area: "support", budget: 20, intents: ["help"],
    activation: "report", uncovered: "refuse", tasks: [{ type: "contact.reply", mode: "shadow" }] });
  await accepted("page.create", { id: "book", title: "Guide", body: "", readRoles: [] });
  await accepted("contact.configure", { seat: "desk", task: "contact.reply", playbook: "book", role: "owner",
    quietMs: 100, handoverMs: 10 });
});
afterEach(() => { kernel.space.close(); rmSync(dir, { recursive: true, force: true }); });
async function post(body: string, signature: string | null = sign(body)) {
  return webhook(config, port)(new Request("https://fixture.invalid/", { method: "POST", body,
    headers: signature === null ? {} : { "X-Hub-Signature-256": signature } }));
}
const body = batch({ messages: [message] });
function received() { return kernel.space.eventsOfType("contact.received"); }
function release(index = 0) {
  const { id } = received()[index]!.data as { id: string };
  return kernel.space.append({ stream: "contact:" + id, type: "contact.replied", v: 1, actor: { id: "worker", kind: "agent" },
    principal: "owner", intent: { id: "help", v: 1 }, command: null,
    data: { id, message: message.id, asked: false, kind: "question", text: "reply text" } });
}
async function handover() {
  const { id } = received()[0]!.data as { id: string };
  clock += 11;
  await accepted("contact.escalate", { id, timeout: true });
  expect(kernel.space.eventsOfType("task.routed")).toHaveLength(1);
}
test("GET challenge checks token and mode", async () => {
  for (const [mode, token, status] of [["subscribe", config.verifyToken, 200], ["subscribe", "bad", 403],
    ["other", config.verifyToken, 403]]) {
    const res = await webhook(config, port)(new Request("https://fixture.invalid/?hub.mode=" + mode +
      "&hub.challenge=001&hub.verify_token=" + token));
    expect(res.status).toBe(Number(status));
    if (status === 200) expect(await res.text()).toBe("001");
  }
});
test("signed batches create one CRM party and conversation per sender and survive webhook replay after restart", async () => {
  for (const sig of [null, "sha256=" + "0".repeat(64), sign(body + " ")]) expect((await post(body, sig)).status).toBe(403);
  expect(received()).toHaveLength(0);
  const both = batch({ messages: [message, message] }, { messages: [{ ...message, id: "second", from: undefined,
    from_user_id: "business-user" }] });
  const retries = await Promise.all([post(both), post(both)]);
  expect(retries.map(r => r.status)).toEqual([200, 200]);
  kernel.space.close();
  await open();
  expect((await post(both)).status).toBe(200);
  for (const type of ["party.created", "conversation.opened", "contact.received"])
    expect(kernel.space.eventsOfType(type)).toHaveLength(2);
});
test("unsupported message is recorded and reaches handover", async () => {
  expect((await post(batch({ messages: [{ ...message, type: "image" }] }))).status).toBe(200);
  expect(received()[0]!.data).toMatchObject({ unsupported: true });
  await handover();
});
test("released replies observe pair spacing, resume at acknowledgement, and correlate duplicate status updates", async () => {
  await post(body);
  release();
  release();
  await port.next();
  await port.next();
  expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(6000);
  kernel.space.close();
  await open();
  expect(await port.next()).toBe(false);
  const status = batch({ statuses: [{ id: "wamid.out", recipient_id: message.from, status: "delivered" }] });
  await post(status);
  await post(status);
  expect(kernel.space.eventsOfType("contact.delivered")).toHaveLength(1);
  expect(calls).toHaveLength(2);
});
for (const [kind, count, reason] of [["expired", 0, "window_closed"], ["policy", 1, "window_closed"],
  ["busy", 3, "http_503"], ["interrupted", 0, "delivery_unknown"]] as const) {
  test(kind + " delivery records failure and reaches a person", async () => {
    await post(body);
    const event = release();
    if (kind === "expired") clock += 86_400_000;
    if (kind === "policy") respond = () => Response.json({ error: { code: 131047 } }, { status: 400 });
    if (kind === "busy") respond = () => new Response(null, { status: 503 });
    if (kind === "interrupted") {
      const { id } = event.data as { id: string };
      const result = await kernel.intake({ type: "contact.delivery", id: crypto.randomUUID(),
        actor: { id: "whatsapp", kind: "connector" }, principal: "owner", intent: { id: "help" }, expects: {},
        input: { id, reply: event.seq, status: "attempt" } });
      expect(result.status).toBe("accepted");
      kernel.space.close();
      await open();
    }
    await port.next();
    expect(calls).toHaveLength(count);
    expect(kernel.space.eventsOfType("contact.undelivered")[0]!.data).toMatchObject({ reason });
    await handover();
  });
}
test("invalid connector files report once without logging values or disrupting service", async () => {
  const logs: string[] = [];
  const api = operations(kernel);
  expect(await whatsapp(kernel, api, {}, s => logs.push(s))).toBeUndefined();
  expect(await whatsapp(kernel, api, { SNG_WHATSAPP_VERIFY_TOKEN_FILE: config.verifyToken }, s => logs.push(s)))
    .toBeUndefined();
  expect(logs).toHaveLength(1);
  expect(logs.join(" ")).not.toContain(config.verifyToken);
});
test("message handling and Graph errors keep payload and credentials out of process logs", async () => {
  const spies = [spyOn(console, "error"), spyOn(console, "warn"), spyOn(console, "log")];
  try {
    await post(body);
    release();
    respond = () => Response.json({ error: { message: config.accessToken + message.text.body } }, { status: 400 });
    await port.next();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(kernel.space.eventsOfType("contact.undelivered")[0]!.data).toMatchObject({ reason: "http_400" });
  } finally { for (const spy of spies) spy.mockRestore(); }
});

test("failure receipt after Graph acceptance is durable and routes one handover", async () => {
  await post(body);
  const { seq } = release();
  await port.next();
  const failed = batch({ statuses: [{ id: "wamid.out", recipient_id: message.from, status: "failed",
    biz_opaque_callback_data: String(seq), errors: [{ code: 131047 }] }] });
  expect((await post(failed)).status).toBe(200);
  expect((await post(failed)).status).toBe(200);
  expect(kernel.space.eventsOfType("contact.undelivered")).toMatchObject([{ data: { reason: "window_closed" } }]);
  await handover();
});
test("revoked authority prevents dispatch until the narrow delegation is restored", async () => {
  await post(body);
  release();
  await accepted("delegation.revoke", { agent: "whatsapp", principal: "owner" });
  await expect(port.next()).rejects.toThrow("delegation");
  expect(calls).toHaveLength(0);
  await accepted("delegation.grant", { agent: "whatsapp", principal: "owner", cap: channelCap });
  expect(await port.next()).toBe(true);
  expect(calls).toHaveLength(1);
});

async function connectorFiles() {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries({ APP_SECRET: config.appSecret, VERIFY_TOKEN: config.verifyToken,
    ACCESS_TOKEN: config.accessToken, PHONE_NUMBER_ID: config.phoneId })) {
    const path = join(dir, name);
    await Bun.write(path, value + "\n");
    env["SNG_WHATSAPP_" + name + "_FILE"] = path;
  }
  return env;
}
test("an outage reports the need for human coverage once per day", async () => {
  await post(body);
  release();
  await accepted("delegation.revoke", { agent: "whatsapp", principal: "owner" });
  const warnings: string[] = [];
  const now = spyOn(Date, "now").mockImplementation(() => clock);
  const service = await whatsapp(kernel, operations(kernel), await connectorFiles(), s => warnings.push(s));
  try {
    await Bun.sleep(300);
    expect(warnings).toHaveLength(1);
    clock += 86_400_000;
    await Bun.sleep(300);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain("People must handle customers");
    expect((await post(body)).status).toBe(503);
  } finally { await service?.stop(); now.mockRestore(); }
});
test("configured service reads four files and serves the signed webhook on the API listener", async () => {
  const api = operations(kernel);
  const service = await whatsapp(kernel, api, await connectorFiles());
  expect(service).toBeDefined();
  const path = "/connectors/whatsapp/webhook";
  const server = serveHttp(api, () => null, 0, undefined, "localhost", new Map([[path, service!.handle]]));
  try {
    const res = await fetch(new URL(path, server.url), {
      method: "POST", headers: { "X-Hub-Signature-256": sign(body) }, body,
    });
    expect(res.status).toBe(200);
    expect(received()).toHaveLength(1);
    expect((await fetch(new URL("/contact.queue", server.url))).status).toBe(401);
  } finally { await server.stop(); await service!.stop(); }
});
test("an early receipt without a callback reference retries until the Graph id is recorded", async () => {
  await post(body);
  release();
  const seen: number[] = [];
  const receipt = batch({ statuses: [{ id: "wamid.early", recipient_id: message.from, status: "read" }] });
  const racing = await channel(kernel, operations(kernel), "whatsapp", async () => {
    seen.push((await post(receipt)).status);
    return { status: "accepted", external: "wamid.early" };
  });
  await racing.next();
  seen.push((await post(receipt)).status);
  expect(seen).toEqual([503, 200]);
  expect(kernel.space.eventsOfType("contact.delivered")).toMatchObject([{ data: { status: "read" } }]);
});

test("a broad grant reports once, continues intake and dispatch, and hands over unanswered messages", async () => {
  const warnings: string[] = [];
  port = await channel(kernel, operations(kernel), "whatsapp", async () => {
    calls.push(clock);
    return { status: "accepted", external: "out" };
  }, warning => warnings.push(warning));
  await post(body);
  release();
  await accepted("delegation.grant", { agent: "whatsapp", principal: "owner", cap: [...channelCap, "contact.conversation"] });
  expect((await post(batch({ messages: [{ ...message, id: "again" }] }))).status).toBe(200);
  await port.next();
  expect(calls).toHaveLength(1);
  expect(warnings).toHaveLength(1);
  await handover();
});

test("a partial grant records an unsendable reply for handover", async () => {
  await post(body);
  release();
  await accepted("delegation.grant", { agent: "whatsapp", principal: "owner", cap: ["contact.delivery"] });
  expect((await post(body)).status).toBe(503);
  await port.next();
  expect(calls).toHaveLength(0);
  expect(kernel.space.eventsOfType("contact.undelivered")).toHaveLength(1);
  await handover();
});

test("a receipt with both identifiers locates the outbound provider id", async () => {
  await post(body);
  release();
  await port.next();
  const status = { id: "wamid.out", recipient_user_id: "scoped", recipient_id: message.from, status: "failed" };
  expect((await post(batch({ statuses: [status] }))).status).toBe(200);
  expect(kernel.space.eventsOfType("contact.undelivered")).toHaveLength(1);
  await handover();
});

test("a scoped sender joins the existing phone conversation across restarts", async () => {
  await post(body);
  await post(batch({ messages: [{ ...message, id: "both", from_user_id: "scoped" }] }));
  kernel.space.close();
  await open();
  await post(batch({ messages: [{ ...message, id: "scoped-only", from: undefined, from_user_id: "scoped" }] }));
  expect(received()).toHaveLength(3);
  expect(new Set(received().map(e => e.stream)).size).toBe(1);
  expect(kernel.space.eventsOfType("party.created")).toHaveLength(1);
});

test("a replay that introduces an alias links the sender without duplicating the message", async () => {
  await post(body);
  const replay = batch({ messages: [{ ...message, from_user_id: "scoped" }] });
  await post(replay);
  await post(replay);
  await post(batch({ messages: [{ ...message, from: undefined, from_user_id: "scoped", id: "next" }] }));
  expect(received()).toHaveLength(2);
  expect(new Set(received().map(e => e.stream)).size).toBe(1);
  expect(kernel.space.eventsOfType("contact.senderlinked")).toHaveLength(1);
});

test("another recipient sends while a pair waits for spacing or a retry", async () => {
  const recipients: string[] = [];
  const fake = async (_url: string, init: RequestInit) => {
    recipients.push(JSON.parse(String(init.body)).to);
    if (recipients.length === 1) return new Response(null, { status: 503 });
    return Response.json({ messages: [{ id: "out-" + recipients.length }] });
  };
  port = await channel(kernel, operations(kernel), "whatsapp", graph(config, fake as typeof fetch,
    () => clock, async ms => { await Bun.sleep(10); clock += ms; }));
  await post(batch({ messages: [message, { ...message, from: "other", id: "other-in" }] }));
  clock += 10_000;
  release();
  release();
  release(1);
  while (await port.next()) {}
  expect(recipients).toEqual([message.from, "other", message.from, message.from]);
});

test("malformed items produce a handover note or one content-free warning and preserve siblings", async () => {
  const handler = webhook(config, port);
  const payload = batch({ messages: [null, {}, { ...message, timestamp: "invalid" },
    { ...message, from: "other", id: "other" }] });
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (let i = 0; i < 2; i++) {
      expect((await handler(new Request("https://fixture.invalid/", { method: "POST", body: payload,
        headers: { "X-Hub-Signature-256": sign(payload) } }))).status).toBe(200);
    }
    expect(received()).toHaveLength(2);
    expect(received()[0].data).toMatchObject({ unsupported: true });
    expect(warning.mock.calls).toEqual([["WhatsApp webhook contains an unidentifiable update."]]);
    await handover();
  } finally { warning.mockRestore(); }
});

test("failed webhook authentication consumes a separate address budget and signed deliveries still arrive", async () => {
  const server = serveHttp(operations(kernel), () => null, 0, { address: 1, token: 1 }, "localhost",
    new Map([["/hook", webhook(config, port)]]));
  try {
    const codes = [];
    for (const signature of [sign("invalid"), sign("invalid"), sign(body)]) {
      codes.push((await server.fetch(new Request(new URL("/hook", server.url), { method: "POST", body,
        headers: { "X-Hub-Signature-256": signature } }))).status);
    }
    expect(codes).toEqual([403, 429, 200]);
    expect(received()).toHaveLength(1);
  } finally { await server.stop(); }
});

test("a slightly future inbound timestamp permits an immediate reply", async () => {
  await post(batch({ messages: [{ ...message, timestamp: String(Number(message.timestamp) + 10) }] }));
  release();
  await port.next();
  expect(calls).toHaveLength(1);
  expect(kernel.space.eventsOfType("contact.undelivered")).toHaveLength(0);
});

test("a malformed status opens no conversation and only warns", async () => {
  const handler = webhook(config, port);
  expect((await post(body)).status).toBe(200);
  const payload = batch({ statuses: [{ recipient_id: "100000", recipient_user_id: "US.X" }] });
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const response = await handler(new Request("https://fixture.invalid/", { method: "POST", body: payload,
      headers: { "X-Hub-Signature-256": sign(payload) } }));
    expect(response.status).toBe(200);
    expect(received()).toHaveLength(1);
    expect(kernel.space.eventsOfType("party.created")).toHaveLength(1);
    expect(warning.mock.calls).toEqual([["WhatsApp webhook contains an unidentifiable update."]]);
  } finally { warning.mockRestore(); }
});
