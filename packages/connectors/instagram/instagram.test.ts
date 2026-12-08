import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKernel } from "@singularity/kernel";
import { operations } from "../../interface";
import { contact, crm, knowledge, work } from "../../modules";
import { rebuild } from "@singularity/kernel";
import { instagram } from "../../server/instagram";
import { tokenFile } from "../../server/instagram-token";
import { stat } from "node:fs/promises";
import { channel, observedChannelCap } from "../channel";
import { graph, webhook } from "./index";

// Hand-written fixtures in Meta's documented Instagram Login shape. All values are synthetic.
const config = { appSecret: "fixture-secret", verifyToken: "fixture-verify", account: "42" };
const initial = 1_700_000_000_000;
const day = 86_400_000;
const body = "fixture customer text";
const sender = "customer";
const message = { mid: "in", text: body };
let dir: string, clock: number, kernel: ReturnType<typeof openKernel>, port: Awaited<ReturnType<typeof channel>>;
let calls: Record<string, unknown>[], logs: string[], delays: number[];
let respond: () => Response;
const warn = (s: string) => logs.push(s);
async function open() {
  kernel = openKernel(join(dir, "space.db"), [contact, crm, knowledge, work], { clock: () => new Date(clock) });
  const fake = async (url: string, init: RequestInit) => {
    expect(url).toBe("https://graph.instagram.com/v27.0/42/messages");
    expect(init.headers).toMatchObject({ Authorization: "Bearer fixture-access" });
    calls.push(JSON.parse(String(init.body)));
    return respond();
  };
  const send = graph(config.account, () => "fixture-access", fake, () => clock, async ms => {
    delays.push(ms);
    clock += ms;
  }, warn);
  port = await channel(kernel, operations(kernel), "instagram", send, warn, config.account);
}
async function accepted(type: string, input: unknown) {
  const result = await kernel.intake({ id: crypto.randomUUID(), type, actor: { id: "owner", kind: "person" },
    principal: null, intent: { id: "help" }, expects: {}, input });
  expect(result).toMatchObject({ status: "accepted" });
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "channel-"));
  clock = initial;
  calls = []; logs = []; delays = [];
  respond = () => Response.json({ message_id: "out" });
  await open();
  kernel.bootstrap("owner");
  await accepted("intent.set", { id: "help", goal: "Help", why: "Support", check: "Review", owner: "owner",
    whatWouldChange: "Needs" });
  await accepted("identity.register", { id: "worker", kind: "agent" });
  await accepted("identity.register", { id: "instagram", kind: "connector" });
  await accepted("delegation.grant", { agent: "instagram", principal: "owner", cap: observedChannelCap });
  await accepted("seat.create", { id: "desk", holder: "worker", area: "support", budget: 20, intents: ["help"],
    activation: "report", uncovered: "refuse", tasks: [{ type: "contact.reply", mode: "shadow" }] });
  await accepted("page.create", { id: "book", title: "Guide", body: "", readRoles: [] });
  await accepted("contact.configure", { seat: "desk", task: "contact.reply", playbook: "book", role: "owner",
    quietMs: 100, handoverMs: 10 });
});
afterEach(() => { kernel.space.close(); rmSync(dir, { recursive: true, force: true }); });
function envelope(field: object, outgoing = false) {
  return JSON.stringify({ object: "instagram", entry: [{ id: config.account, time: clock, messaging: [{
    sender: { id: outgoing ? config.account : sender }, recipient: { id: outgoing ? sender : config.account },
    timestamp: clock, ...field }] }] });
}
function post(payload: string, signed = payload) {
  const signature = createHmac("sha256", config.appSecret).update(signed).digest("hex");
  return webhook(config, port, warn)(new Request("https://fixture.invalid/", { method: "POST", body: payload,
    headers: { "X-Hub-Signature-256": "sha256=" + signature } }));
}
async function incoming() { expect((await post(envelope({ message }))).status).toBe(200); }
function row() { return [...rebuild(kernel.space, contact.projections.conversations).values()][0]!; }
function release(kind: "person" | "agent" = "agent", text = "fixture reply") {
  const { id } = row();
  kernel.space.append({ stream: "contact:" + id, type: "contact.replied", v: 1, actor: { kind, id: kind },
    principal: "owner", intent: { id: "help", v: 1 }, command: null,
    data: { id, message: message.mid, asked: true, kind: "question", text } });
}
test("challenge, forged signature, changed bytes and replay after restart", async () => {
  const get = (token: string) => webhook(config, port)(new Request("https://fixture.invalid/?hub.mode=subscribe" +
    "&hub.challenge=001&hub.verify_token=" + token));
  expect((await get("wrong")).status).toBe(403);
  expect(await (await get(config.verifyToken)).text()).toBe("001");
  const payload = envelope({ message });
  expect((await post(payload, "forged")).status).toBe(403);
  expect((await post(payload + " ", payload)).status).toBe(403);
  expect(kernel.space.eventsOfType("contact.received")).toHaveLength(0);
  await incoming();
  kernel.space.close();
  await open();
  await incoming();
  for (const type of ["party.created", "conversation.opened", "contact.received"])
    expect(kernel.space.eventsOfType(type)).toHaveLength(1);
  expect(row()).toMatchObject({ account: config.account, sender });
});
test("edits, retractions and reactions preserve classification across replays", async () => {
  await incoming();
  release();
  for (const field of [{ message_edit: { mid: "in", text: "edited", num_edit: 2 } },
    { message_edit: { mid: "in", text: "older", num_edit: 1 } },
    { reaction: { mid: "in", action: "react", reaction: "like" } }, { message: { mid: "in", is_deleted: true } }]) {
    expect((await post(envelope(field))).status).toBe(200);
    expect((await post(envelope(field))).status).toBe(200);
  }
  await incoming();
  expect(row().messages[0]?.originalText).toBe(body);
  expect(row().messages[0]).toMatchObject({ retracted: true, asked: true, reaction: "like", customerData: { text: "edited" } });
  expect(row().asks).toBe(1);
  expect(kernel.space.eventsOfType("contact.updated")).toHaveLength(3);
});
test("own echo and read confirm the send, an app reply takes over and suppresses a queued send", async () => {
  await incoming();
  release();
  await port.next();
  const echo = (mid: string) => envelope({ message: { mid, text: "business reply", is_echo: true } }, true);
  await post(echo("out"));
  expect(row().state).toBe("waiting");
  expect(kernel.space.eventsOfType("contact.deliveryrecorded").at(-1)?.data).toMatchObject({ status: "echoed" });
  await post(envelope({ read: { mid: "out" } }));
  expect(kernel.space.eventsOfType("contact.delivered").at(-1)?.data).toMatchObject({ status: "read" });
  release();
  await post(echo("native"));
  await post(echo("native"));
  await port.next();
  expect(calls).toHaveLength(1);
  expect(row().messages.at(-1)).toMatchObject({ direction: "out", actorKind: "person", text: "business reply" });
  expect(row().state).toBe("with_person");
  const queue = await operations(kernel).call("contact.queue", {}, { actor: { kind: "person", id: "owner" }, principal: null });
  expect(queue).toMatchObject({ value: [{ state: "with_person" }] });
  expect(JSON.stringify(queue)).not.toContain("pending");
  expect(kernel.space.eventsOfType("task.routed")).toHaveLength(1);
});
test("attachment reaches a person without downloading content", async () => {
  await post(envelope({ message: { mid: "media", attachments: [{ type: "image", payload: { url: "unused" } }] } }));
  expect(row().needsPerson).toBe(true);
  clock += 11;
  await accepted("contact.escalate", { id: row().id, timeout: true });
  expect(row().state).toBe("with_person");
});
for (const [kind, hours, sent, tagged] of [["person", 2, true, false], ["person", 30, true, true],
  ["agent", 24, false, false], ["person", 192, false, false]] as const) {
  test(kind + " at " + hours + " hours", async () => {
    await incoming();
    release(kind);
    clock += hours * 3600_000;
    await port.next();
    expect(calls).toHaveLength(sent ? 1 : 0);
    if (sent) {
      expect(calls[0]).toMatchObject({ recipient: { id: sender }, message: { text: "fixture reply" } });
      expect(calls[0]?.tag).toBe(tagged ? "HUMAN_AGENT" : undefined);
    } else {
      expect(row()).toMatchObject({ state: "with_person", failureReason: "window_closed" });
      if (hours > 168) expect(row().customerMustWrite).toBe(true);
    }
  });
}
for (const [code, sub, reason] of [[10, 2534022, "window_closed"], [10, 2018278, "window_closed"],
  [551, 0, "recipient_unavailable"], [200, 1545041, "recipient_unavailable"], [10, 2534037, "not_thread_owner"],
  [10, 2018300, "not_thread_owner"], [200, 2534041, "configuration_error"]] as const) {
  test("Graph error " + code + "/" + sub, async () => {
    await incoming();
    respond = () => Response.json({ error: { code, error_subcode: sub, message: body + "fixture-access" } }, { status: 400 });
    release();
    release();
    await port.next();
    expect(row()).toMatchObject({ state: "with_person", failureReason: reason });
    expect(kernel.space.eventsOfType("task.routed")).toHaveLength(1);
    expect(logs.length).toBe(reason === "configuration_error" ? 1 : 0);
    for (const value of [body, "fixture-access", config.appSecret, config.verifyToken])
      expect(logs.join(" ")).not.toContain(value);
  });
}
test("UTF-8 byte limit refuses without sending", async () => {
  await incoming();
  release("person", "é".repeat(501));
  await port.next();
  expect(row()).toMatchObject({ state: "with_person", failureReason: "too_long" });
  expect(calls).toHaveLength(0);
});
test("rate limits back off before retrying and exhausted attempts reach a person", async () => {
  await incoming();
  respond = () => Response.json({ error: { code: 613 } }, { status: 400 });
  release();
  await port.next();
  expect(delays).toEqual([1000, 2000]);
  expect(row()).toMatchObject({ state: "with_person", failureReason: "rate_limited" });
});
test("refresh timing, atomic private file and daily redacted failure report", async () => {
  const path = join(dir, "token");
  const save = (age: number, remaining: number) => Bun.write(path, JSON.stringify({ token: "fixture-access",
    issuedAt: clock - age, expiresAt: clock + remaining }));
  let requests = 0;
  let fail = false;
  const fake = async (url: URL) => {
    requests++;
    expect(url.searchParams.get("grant_type")).toBe("ig_refresh_token");
    if (fail) throw new Error(url.href);
    return Response.json({ access_token: "refreshed", expires_in: 60 * day / 1000 });
  };
  const load = () => tokenFile(path, fake as typeof fetch, () => clock, warn);
  await save(day - 1, day);
  await (await load()).refresh();
  await save(day, 10 * day + 1);
  await (await load()).refresh();
  expect(requests).toBe(0);
  await save(day, 10 * day);
  const tokens = await load();
  await tokens.refresh();
  expect(tokens.token()).toBe("refreshed");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(await Bun.file(path).json()).toEqual({ token: "refreshed", issuedAt: clock, expiresAt: clock + 60 * day });
  fail = true;
  clock += 51 * day;
  await tokens.refresh();
  await tokens.refresh();
  await (await load()).refresh();
  clock += day;
  await tokens.refresh();
  expect(logs).toHaveLength(2);
  expect(logs.join(" ")).not.toContain("refreshed");
  clock += 10 * day;
  const count = requests;
  await tokens.refresh();
  expect(requests).toBe(count);
});

test("the same external identity and mid on two business accounts open separate conversations", async () => {
  await incoming();
  const second = await channel(kernel, operations(kernel), "instagram", async () => ({ status: "accepted" }),
    warn, "43");
  await second.inbound({ sender, receivedAt: clock, message: message.mid, text: body });
  expect(kernel.space.eventsOfType("party.created")).toHaveLength(2);
  expect(kernel.space.eventsOfType("contact.received")).toHaveLength(2);
});
test("a native reply observed during rate-limit backoff prevents another worker attempt", async () => {
  await incoming();
  release();
  let observed: Promise<Response> | undefined;
  const fake = async () => {
    calls.push({});
    return new Response(null, { status: 429 });
  };
  const send = graph(config.account, () => "fixture-access", fake, () => clock, async () => {
    observed = post(envelope({ message: { mid: "native", text: "native", is_echo: true } }, true));
    await Bun.sleep(5);
  });
  port = await channel(kernel, operations(kernel), "instagram", send, warn, config.account);
  await port.next();
  expect((await observed)?.status).toBe(200);
  expect(calls).toHaveLength(1);
  expect(row().messages.at(-1)).toMatchObject({ text: "native", direction: "out" });
  expect(row().state).toBe("with_person");
});
test("the service reports partial configuration safely and serves signed intake with four files", async () => {
  const api = operations(kernel);
  const env: Record<string, string> = {};
  expect(await instagram(kernel, api, env, warn)).toBeUndefined();
  expect(logs).toHaveLength(0);
  for (const [name, value] of Object.entries({ VERIFY_TOKEN: config.verifyToken, APP_SECRET: config.appSecret,
    ACCOUNT_ID: config.account, ACCESS_TOKEN: JSON.stringify({ token: "fixture-access", issuedAt: Date.now(),
      expiresAt: Date.now() + 60 * day }) })) {
    const path = join(dir, name);
    await Bun.write(path, value);
    env["SNG_INSTAGRAM_" + name + "_FILE"] = path;
    if (name === "VERIFY_TOKEN") expect(await instagram(kernel, api, env, warn)).toBeUndefined();
  }
  expect(logs).toEqual(["Instagram connector unavailable. Check the four connector files and account ID."]);
  const service = await instagram(kernel, api, env, warn);
  try {
    const payload = envelope({ message });
    const signature = createHmac("sha256", config.appSecret).update(payload).digest("hex");
    const res = await service!.handle(new Request("https://fixture.invalid/", { method: "POST", body: payload,
      headers: { "X-Hub-Signature-256": "sha256=" + signature } }));
    expect(res.status).toBe(200);
    expect(row().account).toBe(config.account);
  } finally { await service?.stop(); }
});

test("misaddressed accounts warn once and malformed entries preserve valid siblings for replay", async () => {
  const handler = webhook(config, port, warn);
  const entry = JSON.parse(envelope({ message })).entry[0];
  const payload = JSON.stringify({ object: "instagram", entry: [null, { ...entry, id: "43" }, entry] });
  for (let retry = 0; retry < 2; retry++) {
    const sig = createHmac("sha256", config.appSecret).update(payload).digest("hex");
    const res = await handler(new Request("https://fixture.invalid/", { method: "POST", body: payload,
      headers: { "X-Hub-Signature-256": "sha256=" + sig } }));
    expect(res.status).toBe(503);
  }
  expect(logs).toHaveLength(2);
  expect(logs.join(" ")).not.toContain(body);
  expect(kernel.space.eventsOfType("contact.received")).toHaveLength(1);
});

test("an echo during the Graph request waits for its accepted ID", async () => {
  await incoming();
  release();
  let echo: Promise<Response> | undefined;
  const fake = async () => {
    echo = post(envelope({ message: { mid: "early", text: "fixture reply", is_echo: true } }, true));
    await Bun.sleep(5);
    return Response.json({ message_id: "early" });
  };
  port = await channel(kernel, operations(kernel), "instagram", graph(config.account, () => "fixture-access",
    fake, () => clock), warn, config.account);
  await port.next();
  expect((await echo)?.status).toBe(200);
  expect(kernel.space.eventsOfType("contact.observed")).toHaveLength(0);
  expect(kernel.space.eventsOfType("contact.deliveryrecorded").at(-1)?.data).toMatchObject({ status: "echoed" });
});
for (const known of [false, true]) {
  test("unknown updates are acknowledged without recording, known conversation " + known, async () => {
    if (known) await incoming();
    for (const field of [{ reaction: { mid: "old", action: "react", reaction: "love" } },
      { message_edit: { mid: "old", text: "change", num_edit: 1 } }, { message: { mid: "old", is_deleted: true } }]) {
      expect((await post(envelope(field))).status).toBe(200);
    }
    expect(kernel.space.eventsOfType("contact.updated")).toHaveLength(0);
    expect(kernel.space.eventsOfType("conversation.opened")).toHaveLength(known ? 1 : 0);
  });
}
test("replaying a mixed batch acknowledges the unknown update and records the message once", async () => {
  const batch = JSON.parse(envelope({ message }));
  batch.entry.push(JSON.parse(envelope({ reaction: { mid: "old", action: "react", reaction: "love" } })).entry[0]);
  for (let i = 0; i < 2; i++) expect((await post(JSON.stringify(batch))).status).toBe(200);
  expect(kernel.space.eventsOfType("contact.received")).toHaveLength(1);
  expect(kernel.space.eventsOfType("contact.updated")).toHaveLength(0);
});
for (const crash of [false, true]) {
  test("matching echo confirms an uncertain send, restart " + crash, async () => {
    await incoming();
    release();
    let echo: Promise<Response> | undefined;
    const payload = envelope({ message: { mid: "lost", text: "fixture reply", is_echo: true } }, true);
    if (crash) {
      const attempt = await kernel.intake({ id: crypto.randomUUID(), type: "contact.delivery",
        actor: { id: "instagram", kind: "connector" },
        principal: "owner", intent: { id: "help" }, expects: {}, input: {
          id: row().id, reply: row().lastReply, status: "attempt" } });
      expect(attempt.status).toBe("accepted");
      kernel.space.close();
      await open();
    } else {
      respond = () => { echo = post(payload); throw new Error("response lost"); };
    }
    await port.next();
    expect((await (echo ?? post(payload))).status).toBe(200);
    expect((await post(payload)).status).toBe(200);
    expect(row().messages.filter(m => m.direction === "out")).toMatchObject([{ actorKind: "agent", external: "lost" }]);
    expect(row().failureReason).toBeUndefined();
    expect(row().task).toBeUndefined();
    const task = kernel.space.eventsOfType("task.routed")[0]!;
    expect(rebuild(kernel.space, work.projections.tasks).get(task.stream.slice(5))?.proofs).toHaveLength(1);
  });
}
for (const native of [true, false]) {
  test("unclaimed handover routes a rate-limited reminder, native reply " + native, async () => {
    await incoming();
    if (native) await post(envelope({ message: { mid: "native", text: "native", is_echo: true } }, true));
    else await accepted("contact.escalate", { id: row().id, reason: "no_answer", asked: false, message: message.mid });
    const sweep = () => accepted("contact.escalate", { id: row().id, timeout: true });
    const owner = { actor: { kind: "person", id: "owner" } as const, principal: null };
    const queue = () => operations(kernel).call("contact.queue", {}, owner);
    await post(envelope({ message: { mid: "again", text: "hello?" } }));
    clock += 10;
    expect(await queue()).toMatchObject({ value: [{ wroteAgainAgeMs: 10, state: "with_person" }] });
    await sweep();
    expect(kernel.space.eventsOfType("task.routed").at(-1)?.data).toMatchObject({ role: "owner" });
    await post(envelope({ message: { mid: "third", text: "anyone?" } }));
    expect(kernel.space.eventsOfType("task.routed")).toHaveLength(2);
    const early = await kernel.intake({ id: crypto.randomUUID(), type: "contact.escalate",
      actor: { kind: "person", id: "owner" }, principal: null, intent: { id: "help" }, expects: {},
      input: { id: row().id, timeout: true } });
    expect(early.status).toBe("refused");
    clock += 10;
    await sweep();
    expect(kernel.space.eventsOfType("task.routed")).toHaveLength(3);
  });
}
test("invalid token routes follow-up and reports once per day without credentials", async () => {
  respond = () => Response.json({ error: { code: 190, message: "fixture-access" } }, { status: 400 });
  for (let i = 0; i < 3; i++) {
    if (i === 2) clock += day;
    await post(envelope({ message: { mid: String(i), text: body } }));
    release("person");
    await port.next();
    expect(logs).toHaveLength(i === 2 ? 2 : 1);
  }
  expect(logs[0]).toMatch(/token/i);
  expect(logs.join(" ")).not.toContain("fixture-access");
  expect(row()).toMatchObject({ state: "with_person", failureReason: "invalid_token" });
});
test("the reply window accepts Unix seconds and milliseconds and reports implausible timestamps once", async () => {
  const send = graph("42", () => "fixture-access", async () => Response.json({ message_id: "out" }),
    () => clock, Bun.sleep, warn);
  const attempt = (at: number) => send({ sender, text: body, reply: 1, lastInbound: () => at, authorize() {} });
  for (const at of [clock, clock / 1000]) expect((await attempt(at)).status).toBe("accepted");
  for (const at of [1, clock * 1000]) expect((await attempt(at)).reason).toBe("invalid_timestamp");
  expect(logs).toHaveLength(1);
});
test("a valid customer timestamp restores the window after a malformed future timestamp", async () => {
  await post(envelope({ message, timestamp: clock * 1000 }));
  release();
  await port.next();
  expect(row().failureReason).toBe("invalid_timestamp");
  await post(envelope({ message: { mid: "again", text: body }, timestamp: clock / 1000 }));
  release("person");
  await port.next();
  expect(calls).toHaveLength(1);
});
test("a late confirmation keeps an intervening customer's handover actionable", async () => {
  await incoming();
  release();
  respond = () => { throw new Error("response lost"); };
  await port.next();
  const task = row().task!;
  await post(envelope({ message: { mid: "again", text: "please help" } }));
  await post(envelope({ message: { mid: "lost", text: "fixture reply", is_echo: true } }, true));
  expect(row()).toMatchObject({ state: "with_person", task });
  expect(row().failureReason).toBeUndefined();
  expect(rebuild(kernel.space, work.projections.tasks).get(task)).toMatchObject({
    proofs: [], definitionOfDone: expect.stringContaining("Do not resend") });
});
test("replay preserves the closure of a historical follow-up with accurate echo evidence", async () => {
  await incoming();
  release();
  respond = () => { throw new Error("response lost"); };
  await port.next();
  const id = row().task!;
  kernel.space.append({ stream: "task:" + id, type: "contact.resendconfirmed", v: 1,
    actor: { kind: "connector", id: "instagram" }, principal: "owner", intent: { id: "help", v: 1 }, command: null,
    data: { id, reply: row().lastReply, external: "lost", release: true } });
  const task = rebuild(kernel.space, work.projections.tasks).get(id);
  expect(task?.proofs).toEqual([expect.stringContaining("an echo with identical text was observed")]);
});
async function assign(task: string) {
  await accepted("assignment.propose", { id: "a1", task, assignee: "owner" });
  await accepted("assignment.confirm", { id: "a1" });
}
for (const engaged of [true, false]) {
  test("B1 identical native echo after a lost send, follow-up assigned " + engaged, async () => {
    await incoming();
    release("agent", "worker words");
    respond = () => { throw new Error("response lost"); };
    await port.next();
    const task = row().task!;
    expect(row().failureReason).toBe("delivery_unknown");
    if (engaged) await assign(task);
    clock += 120_000;
    const echo = envelope({ message: { mid: "person-retype", text: "worker words", is_echo: true } }, true);
    expect((await post(echo)).status).toBe(200);
    expect(row().failureReason).toBeUndefined();
    const followup = rebuild(kernel.space, work.projections.tasks).get(task)!;
    if (engaged) {
      expect(row()).toMatchObject({ task, state: "with_person" });
      expect(followup.proofs).toEqual([]);
      expect(followup.definitionOfDone).toContain("an echo with identical text was observed");
      await accepted("contact.takeover", { id: row().id, assignment: "a1" });
    } else {
      expect(row().state).toBe("waiting");
      expect(row().task).toBeUndefined();
      expect(followup.proofs).toEqual([expect.stringContaining("an echo with identical text was observed")]);
      expect(kernel.space.eventsOfType("task.routeupdated")).toHaveLength(1);
    }
  });
}
for (const action of ["edit", "unsend", "expired"]) {
  test("B5 out-of-order " + action + " across restart", async () => {
    const field = action === "unsend" ? { message: { mid: "in", is_deleted: true } } :
      { message_edit: { mid: "in", text: "updated text", num_edit: 1 } };
    expect((await post(envelope(field))).status).toBe(200);
    kernel.space.close();
    await open();
    if (action === "expired") clock += day;
    await incoming();
    const received = row().messages[0];
    if (action === "edit")
      expect(received).toMatchObject({ originalText: body, customerData: { text: "updated text" } });
    if (action === "unsend") expect(received?.retracted).toBe(true);
    if (action === "expired") {
      expect(kernel.space.eventsOfType("contact.updatequeued")).toHaveLength(1);
      expect(received?.customerData).toEqual({ text: body });
      expect(kernel.space.eventsOfType("contact.updated")).toHaveLength(0);
    }
  });
}
test("resolution closes reminders left open by an earlier takeover", async () => {
  await incoming();
  await accepted("contact.escalate", { id: row().id, reason: "no_answer", asked: false, message: message.mid });
  await post(envelope({ message: { mid: "again", text: "hello?" } }));
  clock += 10;
  await accepted("contact.escalate", { id: row().id, timeout: true });
  const reminder = kernel.space.eventsOfType("task.routed").at(-1)!.stream.slice(5);
  // Historical takeovers recorded only this event, leaving the reminder open.
  kernel.space.append({ stream: "contact:" + row().id, type: "contact.taken", v: 1,
    actor: { kind: "person", id: "owner" }, principal: null, intent: { id: "help", v: 1 }, command: null,
    data: { id: row().id } });
  await accepted("contact.resolve", { id: row().id });
  expect(rebuild(kernel.space, work.projections.tasks).get(reminder)?.proofs).toHaveLength(1);
});
for (const takeReminder of [true, false]) {
  test("takeover closes reminders, using reminder assignment " + takeReminder, async () => {
    await incoming();
    await accepted("contact.escalate", { id: row().id, reason: "no_answer", asked: false, message: message.mid });
    await post(envelope({ message: { mid: "again", text: "hello?" } }));
    clock += 10;
    await accepted("contact.escalate", { id: row().id, timeout: true });
    const reminder = kernel.space.eventsOfType("task.routed").at(-1)!.stream.slice(5);
    await assign(takeReminder ? reminder : row().task!);
    await accepted("contact.takeover", { id: row().id, assignment: "a1" });
    expect(rebuild(kernel.space, work.projections.tasks).get(reminder)?.proofs).toHaveLength(1);
    await accepted("contact.resolve", { id: row().id });
    expect(rebuild(kernel.space, work.projections.tasks).get(reminder)?.proofs).toHaveLength(1);
  });
}
test("a native echo outside the reconciliation interval remains a person's message", async () => {
  await incoming();
  release();
  respond = () => { throw new Error("response lost"); };
  await port.next();
  clock += day + 1;
  await post(envelope({ message: { mid: "native", text: "fixture reply", is_echo: true } }, true));
  expect(row().messages.at(-1)).toMatchObject({ actorKind: "person", external: "native" });
  expect(row().failureReason).toBe("delivery_unknown");
});
