import { beforeEach, afterEach, test, expect, spyOn } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKernel } from "@singularity/kernel";
import { run } from "@singularity/sim";
import { operations } from "../../packages/interface";
import { channel, channelCap } from "../../packages/connectors/channel";
import { contactWorker } from "../../packages/server/contact-worker";
import { contactDeadline } from "../../packages/server/contact-deadline";
import { configuredContactDriver } from "../../packages/server/contact-worker-driver";
import type { WorkerFactory } from "../../packages/server/contact-turn";
import { WorkerFailure } from "../../packages/worker-claude";
import { setupDesk } from "./contact";
import { owner, submit } from "./actors";
import space from "./space";

// Run the event-services desk with the actual channel and service subscriptions and a synthetic customer.
let kernel: ReturnType<typeof openKernel>, directory: string, time: number;
let port: Awaited<ReturnType<typeof channel>>;
let sent: string[], logs: string[];
const now = () => new Date(time);
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "service-desk-"));
  const path = join(directory, "desk.db");
  const world = { name: "service-desk", userspace: space.modules, people: { owner: "owner" },
    calendar: { start: "2027-01-04" }, actors: [owner], borders: ["contact.reply"] };
  await run(world, { world: world.name, name: "channel-reply", seed: 1, steps: [{ actor: "owner", async run(ctx) {
    await setupDesk(ctx, "case", "visitor", { guide: "A private playbook sentence." }, { generalReply: true });
    await submit(ctx, "delegation.grant", { agent: "inbox", principal: "owner", cap: channelCap });
  } }] }, 1, { saveTo: path });
  time = Date.parse("2027-01-05");
  kernel = openKernel(path, space.modules, { clock: now });
  logs = [];
  sent = [];
  port = await channel(kernel, operations(kernel), "inbox", async item => {
    sent.push(item.text);
    return { status: "accepted", external: "out" };
  });
  await port.inbound({ sender: "visitor", message: "first", text: "Private customer message.", receivedAt: time });
});
afterEach(() => { kernel?.space.close(); rmSync(directory, { recursive: true, force: true }); });
const log = (message: string) => logs.push(message);
const warning = "Contact task has no available worker. The deadline sweep will route waiting customers to people.";
const loop = (worker: WorkerFactory) => contactWorker(kernel, operations(kernel), () => ({ worker }), log);
async function sweep() {
  time += 900_001;
  let tick!: () => Promise<void>;
  const stop = contactDeadline(kernel, operations(kernel), "1000", run => { tick = run; return () => {}; }).start();
  await tick();
  await stop();
  expect(kernel.space.eventsOfType("task.routed")).toHaveLength(1);
}
test("concurrent ticks and a restart during submission send only the final proposed reply", async () => {
  let turns = 0;
  const worker: WorkerFactory = (pages, grants) => async (task, card) => {
    turns++;
    expect(pages.map(p => p.id)).toEqual(["playbook", "guide"]);
    expect(grants).toEqual(["contact.reply"]);
    expect(card.who).toBe("contact-worker");
    await (await loop(worker)).tick();
    return ["old", "final"].map(text => ({ caseId: task.caseId, expects: {}, input: {
      id: task.input.id, message: "first", asked: false, kind: "question", text,
    } }));
  };
  const service = await loop(worker);
  await Promise.all([service.tick(), service.tick()]);
  await (await loop(worker)).tick();
  expect(turns).toBe(1);
  await port.next();
  expect(sent).toEqual(["final"]);
  expect(kernel.space.eventsOfType("gate.released").at(-1)).toMatchObject({
    actor: { id: "contact-worker" }, principal: "owner" });
  expect(logs).toEqual([]);
});
test.each(["refusal", "invalid", "foreign", "module"])("service escalates %s", async fault => {
  const service = await loop(() => task => {
    if (fault === "refusal") throw new WorkerFailure("refusal");
    if (fault === "invalid") return [null as never];
    return [{ caseId: task.caseId, expects: {}, input: { id: fault === "foreign" ? "other" : task.input.id,
      message: "first", asked: false, kind: "answer", text: "Private unsupported answer." } }];
  });
  await service.tick();
  const reasons: Record<string, string> = { refusal: "declined", invalid: "no_answer", foreign: "outside_mandate",
    module: "no_answer" };
  expect(kernel.space.eventsOfType("contact.escalated")[0]?.data).toMatchObject({ reason: reasons[fault] });
  expect(kernel.space.eventsOfType("task.routed")).toHaveLength(1);
  if (fault === "invalid") expect(logs.join(" ")).toContain("deadline sweep");
  else expect(logs).toEqual([]);
});
test.each(["off", "missing key", "cap"])("%s leaves a daily warning and the sweep routes the customer", async fault => {
  const day = now().toISOString().slice(0, 10);
  const recordings = join(directory, "recordings");
  const key = join(directory, "key");
  // Pre-reserve the only call slot to exercise the production driver entirely offline.
  if (fault === "cap") {
    mkdirSync(join(recordings, day), { recursive: true });
    writeFileSync(join(recordings, day, day + ".0.call"), "");
    writeFileSync(key, "synthetic-only");
  }
  const env = { SNG_CONTACT_WORKER: fault === "off" ? "off" : "claude", SNG_CONTACT_WORKER_KEY_FILE: key,
    SNG_CONTACT_WORKER_DAILY_CAP: "1", SNG_CONTACT_WORKER_RECORDINGS: recordings };
  const service = await contactWorker(kernel, operations(kernel), () => configuredContactDriver(kernel.commands, env, now), log);
  await service.tick();
  await service.tick();
  expect(logs).toEqual([warning]);
  expect(kernel.space.eventsOfType("contact.replied")).toHaveLength(0);
  await sweep();
  time += 86_400_000;
  await service.tick();
  if (fault === "cap") expect(logs.at(-1)).toBe("Contact worker " + day + " calls=1 tokens=0");
  else expect(logs).toHaveLength(2);
});

test("a capped Claude turn records one synthetic response and reports aggregate usage across restart", async () => {
  const key = join(directory, "key");
  writeFileSync(key, "synthetic-contact-key");
  const env = { SNG_CONTACT_WORKER: "claude", SNG_CONTACT_WORKER_KEY_FILE: key,
    SNG_CONTACT_WORKER_DAILY_CAP: "1", SNG_CONTACT_WORKER_RECORDINGS: join(directory, "audit") };
  // Hand-written provider response. The fake transport never opens a network connection.
  const response = () => Response.json({
    id: "fixture", type: "message", role: "assistant", model: "fixture", stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "proposal", name: "propose_1", input: {} }],
    usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 3 },
  });
  const transport = spyOn(globalThis, "fetch").mockResolvedValueOnce(response()).mockRejectedValue(new Error("Offline"));
  const configure = () => configuredContactDriver(kernel.commands, env, now);
  const service = () => contactWorker(kernel, operations(kernel), configure, log, join(directory, "warning"));
  try {
    await (await service()).tick();
    await port.inbound({ sender: "second", message: "second", text: "Private second message.", receivedAt: time });
    await (await service()).tick();
    expect(transport).toHaveBeenCalledTimes(1);
    expect(kernel.space.eventsOfType("contact.replied")).toHaveLength(0);
    time += 86_400_000;
    await (await service()).tick();
    await (await service()).tick();
    expect(logs).toEqual([warning,
      "Contact worker 2027-01-05 calls=1 tokens=17"]);
  } finally { transport.mockRestore(); }
});

test("a replayed notification already answered in the log skips the model", async () => {
  // Leave the service subscription at its initial cursor and commit the reply through the ordinary path.
  const event = kernel.space.eventsOfType("contact.received").at(-1)!;
  const { id } = event.data as { id: string };
  const caller = { actor: { kind: "agent" as const, id: "contact-worker" }, principal: "owner" };
  const result = await operations(kernel).call("contact.reply", {
    id: "before-restart", intent: { id: "reply" }, expects: {},
    task: { seat: "help-desk", type: "contact.reply", caseId: "claimed" },
    input: { id, message: "first", asked: false, kind: "question", text: "Already sent." },
  }, caller);
  expect(result).toMatchObject({ status: "accepted" });
  kernel.space.close();
  kernel = openKernel(join(directory, "desk.db"), space.modules, { clock: now });
  let calls = 0;
  await (await loop(() => () => { calls++; return []; })).tick();
  expect(calls).toBe(0);
  expect(kernel.space.eventsOfType("contact.replied")).toHaveLength(1);
});

test("a newer message during generation fences the stale submission and gets one fresh turn", async () => {
  let attempts = 0;
  const service = await loop(() => async task => {
    if (++attempts === 1) await port.inbound({
      sender: "visitor", message: "second", text: "Another private question.", receivedAt: time,
    });
    const latest = task.input.messages.at(-1)!.message;
    const earlier = task.input.messages.slice(0, -1).map(m => ({ message: m.message, asked: false }));
    return [{ caseId: task.caseId, expects: {}, input: {
      id: task.input.id, message: latest, earlier, asked: false, kind: "question", text: latest,
    } }];
  });
  await service.tick();
  expect(kernel.space.eventsOfType("contact.replied")).toHaveLength(0);
  await service.tick();
  await service.tick();
  expect(attempts).toBe(2);
  expect(kernel.space.eventsOfType("contact.replied").map(e => e.data)).toMatchObject([{ message: "second" }]);
});

test("a file key alone never enables paid calls", () => {
  const key = join(directory, "synthetic");
  writeFileSync(key, "synthetic-key");
  const env = { SNG_CONTACT_WORKER: "claude", SNG_CONTACT_WORKER_KEY_FILE: key,
    SNG_CONTACT_WORKER_RECORDINGS: directory };
  for (const cap of [undefined, "0", "1.5", "-1", "999999999999999999"]) {
    expect(configuredContactDriver(kernel.commands, { ...env, SNG_CONTACT_WORKER_DAILY_CAP: cap })).toBeUndefined();
  }
  expect(configuredContactDriver(kernel.commands, { ...env, SNG_CONTACT_WORKER_DAILY_CAP: "1",
    SNG_CONTACT_WORKER_EFFORT: "unknown" })).toBeUndefined();
});
