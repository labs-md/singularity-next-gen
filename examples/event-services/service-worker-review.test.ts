// Regression tests from the independent review of the service worker loop (PR #145).
import { beforeEach, afterEach, test, expect, spyOn } from "bun:test";
import { mkdtempSync, rmSync, readdirSync, writeFileSync, statSync, mkdirSync, chmodSync } from "node:fs";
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
import { setupDesk } from "./contact";
import { owner, submit } from "./actors";
import space from "./space";

let kernel: ReturnType<typeof openKernel>, directory: string, time: number;
let port: Awaited<ReturnType<typeof channel>>;
let logs: string[];
const now = () => new Date(time);
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "probe-145-"));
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
  port = await channel(kernel, operations(kernel), "inbox", async () => ({ status: "accepted", external: "out" }));
});
afterEach(() => { kernel?.space.close(); rmSync(directory, { recursive: true, force: true }); });
const log = (message: string) => logs.push(message);
const reply = (text: string): WorkerFactory => () => async task => {
  const latest = task.input.messages.filter(m => m.direction === "in").at(-1)!.message;
  return [{ caseId: task.caseId, expects: {}, input: { id: task.input.id, message: latest, asked: false,
    kind: "question", text } }];
};

test("a superseded turn stays quiet and leaves the newer message to its own turn", async () => {
  await port.inbound({ sender: "visitor", message: "first", text: "Private customer message.", receivedAt: time });
  let attempts = 0;
  const service = await contactWorker(kernel, operations(kernel), () => ({ worker: () => async task => {
    if (++attempts === 1) await port.inbound({ sender: "visitor", message: "second", text: "Another.", receivedAt: time });
    const latest = task.input.messages.at(-1)!.message;
    const earlier = task.input.messages.slice(0, -1).map(m => ({ message: m.message, asked: false }));
    return [{ caseId: task.caseId, expects: {}, input: { id: task.input.id, message: latest, earlier, asked: false,
      kind: "question", text: "ok" } }];
  } }), log);
  await service.tick(); await service.tick(); await service.tick();
  expect(logs).toEqual([]);
});

test("old notifications are drained in one tick so a new customer is answered at once", async () => {
  const N = 40;
  // Worker off (the default): customers arrive and the deadline sweep routes them all to people.
  const off = await contactWorker(kernel, operations(kernel), () => undefined, log);
  for (let i = 0; i < N; i++) {
    await port.inbound({ sender: "old" + i, message: "m" + i, text: "Old private message.", receivedAt: time });
    await off.tick();
  }
  time += 900_001;
  let sweepTick!: () => Promise<void>;
  const stop = contactDeadline(kernel, operations(kernel), "1000", r => { sweepTick = r; return () => {}; }).start();
  await sweepTick(); await stop();
  await port.inbound({ sender: "fresh", message: "fresh", text: "New private message.", receivedAt: time });
  let calls = 0;
  const service = await contactWorker(kernel, operations(kernel), () => ({ worker: (p, g) => { calls++; return reply("hi")(p, g); } }), log);
  let ticks = 0;
  while (calls === 0 && ticks < 10 * N) { await service.tick(); ticks++; }
  expect(ticks).toBeLessThan(N);
});
