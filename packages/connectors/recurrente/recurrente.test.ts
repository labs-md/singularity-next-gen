import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKernel, rebuild, type Actor } from "@singularity/kernel";
import { operations } from "../../interface";
import { erp, crm, work } from "../../modules";
import { recurrente } from "../../server/recurrente";
import { paymentCap, payments } from "../payment";
import { recurrenteDriver } from "./index";

// Hand-written webhook and checkout fixtures. All credentials, customer data and identifiers are synthetic.
const now = 1700000000;
const key = Buffer.from("fixture signing material");
const config = { signing: "whsec_" + key.toString("base64"), secret: "fixture-api-key", base: "https://api.example" };
const link = "https://checkout.example/customer-fixture";
const fixture = { event_type: "intent.succeeded", status: "succeeded", id: "intent", currency: "GTQ",
  amount_in_cents: 100, checkout: { id: "checkout-id" }, customer: { email: "visitor@example.invalid" } };
const owner: Actor = { kind: "person", id: "owner" };
const connector: Actor = { kind: "connector", id: "recurrente" };
let dir: string, kernel: ReturnType<typeof openKernel>, port: Awaited<ReturnType<typeof payments>>;
let checkoutStatus: number;
let requests: RequestInit[], unavailable: boolean, clock: number;
const fake = (async (url: string, init: RequestInit) => {
  expect(init.headers).toMatchObject({ "X-SECRET-KEY": config.secret });
  if (url.endsWith("/checkouts/missing")) return new Response(null, { status: 404 });
  if (url.endsWith("/checkouts/checkout-id")) return Response.json({ metadata: { request_id: "deposit" } });
  expect(url).toBe(config.base + "/checkouts");
  requests.push(init);
  if (checkoutStatus) return new Response(null, { status: checkoutStatus });
  return unavailable ? new Response(null, { status: 503 }) : Response.json({ checkout_url: link });
}) as typeof fetch;
const driver = recurrenteDriver(config, fake, () => now * 1000);
async function open() {
  kernel = openKernel(join(dir, "space.db"), [crm, erp, work], { clock: () => new Date(clock) });
  port = await payments(kernel, operations(kernel), connector.id, driver.checkout, driver.retryWindowMs);
}
function cmd(type: string, input: unknown, actor = owner) {
  return kernel.intake({ type, input, actor, principal: actor.kind === "person" ? null : "owner",
    id: crypto.randomUUID(), intent: { id: "books" }, expects: {} });
}
async function accepted(type: string, input: unknown) {
  expect(await cmd(type, input)).toMatchObject({ status: "accepted" });
}
const request = { id: "deposit", party: "customer", receivable: "invoice", amount: 250, reference: "quote" };
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "payment-test-"));
  clock = now * 1000;
  requests = [];
  checkoutStatus = 0;
  unavailable = false;
  await open();
  kernel.bootstrap("owner");
  await accepted("intent.set", { id: "books", goal: "Collect", why: "Deposit", check: "Reconcile",
    whatWouldChange: "Terms", owner: "owner" });
  await accepted("identity.register", connector);
  await accepted("delegation.grant", { agent: connector.id, principal: "owner", cap: paymentCap });
  await accepted("currency.set", { currency: "GTQ" });
  await accepted("party.create", { id: "customer", kind: "person", name: "Test party" });
  for (const [id, kind] of [["clearing:recurrente", "cash"], ["invoice", "receivable"], ["sales", "general"]]) {
    await accepted("account.open", { id, kind, name: id });
  }
  await accepted("movement.post", { id: "invoice", amount: 250, debit: "invoice", credit: "sales" });
  await accepted("payment.request", request);
});
afterEach(() => { kernel.space.close(); rmSync(dir, { recursive: true, force: true }); });

function post(changes: object = {}, delivery = "delivery", time = now, forged = false) {
  const body = JSON.stringify({ ...fixture, ...changes });
  const signature = createHmac("sha256", key).update(delivery + "." + time + "." + body).digest("base64");
  return driver.webhook(port.receive, port.recorded)(new Request(config.base, { method: "POST", body, headers: {
    "svix-id": delivery, "svix-timestamp": String(time), "svix-signature": "v1,old v1," + (forged ? "fake" : signature),
  } }));
}
test("checkout retries use the request key and a restart reuses the recorded customer link", async () => {
  unavailable = true;
  await expect(port.next()).rejects.toThrow();
  unavailable = false;
  expect(await port.link("deposit")).toBe(link);
  expect(requests).toHaveLength(2);
  for (const req of requests) {
    expect(req.method).toBe("POST");
    expect(req.headers).toMatchObject({ "Idempotency-Key": "deposit" });
    expect(JSON.parse(String(req.body))).toEqual({ items: [{ quantity: 1, name: "Payment", amount_in_cents: 250,
      currency: "GTQ" }], metadata: { request_id: "deposit" } });
  }
  kernel.space.close();
  await open();
  expect(await port.next()).toBe(true);
  expect(await port.next()).toBe(false);
  expect(requests).toHaveLength(2);
  expect(kernel.space.eventsOfType("payment.linked")).toHaveLength(1);
});
test("a pending retry preserves its original amount and lets later checkouts proceed", async () => {
  await accepted("payment.request", { ...request, id: "another" });
  unavailable = true;
  await expect(port.next()).rejects.toThrow();
  unavailable = false;
  expect((await post()).ok).toBe(true);
  expect(await port.next()).toBe(true);
  expect(requests.at(-1)?.headers).toMatchObject({ "Idempotency-Key": "another" });
  expect(await port.next()).toBe(true);
  expect(requests.at(-1)?.body).toBe(requests[0].body);
  expect(await port.next()).toBe(true);
  expect(await port.next()).toBe(false);
});
test("an ambiguous checkout beyond the provider retry window goes to the owner without another POST", async () => {
  unavailable = true;
  await expect(port.next()).rejects.toThrow();
  clock += driver.retryWindowMs;
  kernel.space.close();
  await open();
  expect(await port.next()).toBe(true);
  expect(await port.link("deposit")).toBeUndefined();
  expect(requests).toHaveLength(1);
  expect([...rebuild(kernel.space, work.projections.tasks).values()]).toMatchObject([{ role: "owner" }]);
});
test("only verified current success applies, with delivery and intent replay protection after restart", async () => {
  for (const [time, forged] of [[now, true], [now - 301, false], [now + 301, false]] as const) {
    expect((await post({}, "delivery", time, forged)).status).toBe(403);
  }
  for (const event_type of ["payment_intent.succeeded", "intent.pending"]) {
    expect((await post({ event_type })).ok).toBe(true);
  }
  expect(kernel.space.eventsOfType("payment.received")).toHaveLength(0);
  expect((await post()).ok).toBe(true);
  kernel.space.close();
  await open();
  for (const [id, delivery] of [["intent", "delivery"], ["intent", "retry"], ["different", "retry"], ["x", "delivery"]]) {
    expect((await post({ id }, delivery)).ok).toBe(true);
  }
  expect(kernel.space.eventsOfType("payment.received")).toHaveLength(1);
  expect(rebuild(kernel.space, erp.projections.requests).get("deposit")?.remaining).toBe(150);
  expect((await post({ amount_in_cents: 150, id: "balance" }, "second")).ok).toBe(true);
  expect(await port.link("deposit")).toBeUndefined();
  expect(await operations(kernel).call("erp.openrequests", {}, { actor: owner, principal: null })).toEqual({ value: {} });
  expect(kernel.space.eventsOfType("movement.posted")).toHaveLength(3);
});
test.each([
  ["foreign currency", { currency: "USD" }], ["overpayment", { amount_in_cents: 251 }],
  ["unknown request", { metadata: { request_id: "unknown" } }], ["absent metadata", { checkout: {} }],
  ["unknown checkout", { checkout: { id: "missing" } }],
] as const)("%s creates one owner task and leaves the balance untouched", async (_, changes) => {
  expect((await post(changes)).ok).toBe(true);
  expect((await post(changes)).ok).toBe(true);
  expect(kernel.space.eventsOfType("payment.unmatched")).toHaveLength(1);
  expect([...rebuild(kernel.space, work.projections.tasks).values()]).toMatchObject([{ role: "owner" }]);
  expect(kernel.space.eventsOfType("movement.posted")).toHaveLength(1);
});
test("webhook transport rejects unsupported methods, absent signatures and oversized bodies", async () => {
  const handle = driver.webhook(port.receive);
  expect((await handle(new Request(config.base))).status).toBe(405);
  expect((await handle(new Request(config.base, { method: "POST" }))).status).toBe(400);
  expect((await handle(new Request(config.base, { method: "POST", body: "{}" }))).status).toBe(403);
  expect((await handle(new Request(config.base, { method: "POST", body: "x".repeat(262145) }))).status).toBe(413);
});
test("signed events with contradictory status or malformed amounts are refused", async () => {
  for (const changes of [{ status: "pending" }, { amount_in_cents: 1.1 }, { currency: null }, { id: "" }]) {
    expect((await post(changes)).status).toBe(400);
  }
  expect(kernel.space.eventsOfType("movement.posted")).toHaveLength(1);
});
test("declines are recorded once and never posted", async () => {
  const decline = { status: "failed", event_type: "intent.failed" };
  await post(decline);
  await post(decline, "retry");
  expect(kernel.space.read({ stream: "payment-request:deposit" }).at(-1)?.type).toBe("payment.failed");
  expect(kernel.space.eventsOfType("payment.failed")).toHaveLength(1);
  expect(kernel.space.eventsOfType("movement.posted")).toHaveLength(1);
});
const decline = { status: "failed", event_type: "intent.failed" };
test("a verified success after a decline applies once", async () => {
  await post(decline);
  await post({}, "success");
  await post({}, "retry");
  expect(kernel.space.eventsOfType("payment.received")).toHaveLength(1);
  expect(kernel.space.eventsOfType("payment.redelivered")).toHaveLength(1);
  expect(rebuild(kernel.space, erp.projections.requests).get("deposit")?.remaining).toBe(150);
  expect(rebuild(kernel.space, work.projections.tasks).size).toBe(0);
});
test.each([decline, { amount_in_cents: 75 }, { currency: "USD" }, { metadata: { request_id: "other" } }])(
  "conflicting notification %o goes to a person and preserves the original receipt", async changes => {
    await post();
    await post(changes, "conflict");
    await post(changes, "another-conflict");
    await post({}, "original-again");
    expect(kernel.space.eventsOfType("payment.unmatched")).toHaveLength(2);
    expect(kernel.space.eventsOfType("payment.redelivered")).toHaveLength(1);
    expect([...rebuild(kernel.space, work.projections.tasks).keys()]).toEqual(["payment-review-recurrente-intent"]);
    expect(rebuild(kernel.space, erp.projections.requests).get("deposit")?.remaining).toBe(150);
  });
test("twenty unreferenced declines record twenty failures and no tasks", async () => {
  for (let i = 0; i < 20; i++) expect((await post({ ...decline, checkout: {}, id: "decline-" + i }, "d" + i)).ok)
    .toBe(true);
  expect(kernel.space.eventsOfType("payment.failed")).toHaveLength(20);
  expect(rebuild(kernel.space, work.projections.tasks).size).toBe(0);
  expect(kernel.space.eventsOfType("movement.posted")).toHaveLength(1);
});
test("a rejected checkout stays open for immediate owner review", async () => {
  checkoutStatus = 422;
  expect(await port.next()).toBe(true);
  expect(await port.next()).toBe(false);
  expect(await port.link("deposit")).toBeUndefined();
  expect(requests).toHaveLength(1);
  expect(rebuild(kernel.space, erp.projections.requests).get("deposit")).toMatchObject({ remaining: 250 });
  expect([...rebuild(kernel.space, work.projections.tasks).values()]).toMatchObject([
    { role: "owner", item: "payment-request:deposit" },
  ]);
});
test.each([401, 403, 409, 429])("checkout HTTP %i retries with the same request", async status => {
  checkoutStatus = status;
  await expect(port.next()).rejects.toThrow();
  checkoutStatus = 0;
  expect(await port.next()).toBe(true);
  expect(requests[1]?.body).toBe(requests[0]?.body);
});
test("a delegated worker without a signed case cannot select a conversation", async () => {
  const agent = { id: "worker", kind: "agent" } as const;
  await accepted("identity.register", agent);
  const operation = "erp.conversationopenrequests";
  await accepted("delegation.grant", { agent: agent.id, principal: owner.id, cap: [operation] });
  const caller = { actor: agent, principal: owner.id };
  const view = (input: object) => operations(kernel).call(operation, input, caller);
  await accepted("party.create", { id: "other", name: "Other", kind: "person" });
  await accepted("payment.request", { ...request, id: "other-deposit", party: "other" });
  for (const party of ["customer", "other"]) {
    await accepted("conversation.open", { id: "case-" + party, party });
    expect(await view({ conversation: "case-" + party })).toMatchObject({ code: "task_restricted" });
  }
  expect(await view({ party: "other" })).not.toHaveProperty("value");
  expect(await view({ conversation: "case-customer", party: "other" })).not.toHaveProperty("value");
  expect(await operations(kernel).call("erp.partyopenrequests", { party: "other" }, caller)).not.toHaveProperty("value");
  expect(await operations(kernel).call("erp.openrequests", {}, caller)).not.toHaveProperty("value");
});

test("party view includes only that party's outstanding requests", async () => {
  await accepted("party.create", { id: "other", name: "Other", kind: "person" });
  await accepted("payment.request", { ...request, id: "other-deposit", party: "other" });
  const query = () => operations(kernel).call("erp.partyopenrequests", { party: "customer" },
    { actor: owner, principal: null });
  expect(await query()).toEqual({ value: { deposit: { ...request, remaining: 250 } } });
  await post({ amount_in_cents: 250 });
  expect(await query()).toEqual({ value: {} });
});
test("settings, request validation and connector permissions", async () => {
  expect((await cmd("currency.set", { currency: "USD" })).status).toBe("refused");
  for (const change of [{}, { party: "missing" }, { amount: -1 }, { amount: 1.5 }, { receivable: "sales" }]) {
    const next = Object.keys(change).length ? { ...request, id: "other", ...change } : request;
    expect((await cmd("payment.request", next)).status).toBe("refused");
  }
  expect((await cmd("movement.post", { id: "unauthorized", debit: "sales", credit: "invoice", amount: 1 },
    connector)).status).toBe("refused");
  const input = { delivery: "d", payment: "p", request: request.id, currency: "GTQ", amount: 1, status: "succeeded" };
  expect((await cmd("payment.receive", input)).status).toBe("refused");
  await accepted("delegation.revoke", { agent: connector.id, principal: "owner" });
  expect((await cmd("payment.receive", input, connector)).status).toBe("refused");
});
test.each([401, 403, 503])("HTTP %i backs off to the cap and reports once until expiry", async status => {
  checkoutStatus = status;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries({ BASE_URL: config.base, WEBHOOK_SECRET: config.signing,
    SECRET_KEY: config.secret })) {
    env["SNG_RECURRENTE_" + name + "_FILE"] = join(dir, name);
    await Bun.write(join(dir, name), value);
  }
  const delays: number[] = [], messages: string[] = [];
  const idle = Promise.withResolvers<void>();
  async function sleep(ms: number, signal: AbortSignal) {
    if (ms === 250) {
      idle.resolve();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      return;
    }
    delays.push(ms);
    if (delays.length === 11) clock += driver.retryWindowMs;
  }
  const service = await recurrente(kernel, operations(kernel), env, m => messages.push(m), fake, sleep);
  await idle.promise;
  await service!.stop();
  expect(delays).toEqual([1250, 2500, 5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000, 300000]);
  expect(messages).toHaveLength(1);
  if (status !== 503) expect(messages[0]).toContain("credentials");
  expect(messages[0]).not.toContain(config.secret);
  expect(requests).toHaveLength(11);
  expect(kernel.space.eventsOfType("payment.reviewrouted").map(e => e.at)).toEqual([new Date(clock).toISOString()]);
});
test("service configuration and outages report once without credentials or customer data", async () => {
  const messages: string[] = [];
  const warn = (message: string) => messages.push(message);
  const api = operations(kernel);
  expect(await recurrente(kernel, api, {}, warn, fake)).toBeUndefined();
  expect(messages).toHaveLength(0);
  const env: Record<string, string> = {};
  const files = { BASE_URL: config.base, WEBHOOK_SECRET: config.signing, SECRET_KEY: config.secret };
  for (const [name, value] of Object.entries(files)) {
    env["SNG_RECURRENTE_" + name + "_FILE"] = join(dir, name);
    await Bun.write(join(dir, name), value);
  }
  expect(await recurrente(kernel, api, { SNG_RECURRENTE_BASE_URL_FILE: link }, warn, fake)).toBeUndefined();
  await accepted("delegation.grant", { agent: connector.id, principal: "owner", cap: [...paymentCap, "movement.post"] });
  const service = await recurrente(kernel, api, env, warn, fake);
  expect(service).toBeDefined();
  await Bun.sleep(1300);
  await service!.stop();
  expect(messages).toHaveLength(2);
  for (const privateValue of [config.secret, config.signing, link, fixture.customer.email]) {
    expect(messages.join(" ")).not.toContain(privateValue);
  }
});
