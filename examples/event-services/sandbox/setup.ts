import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { isObject, openKernel } from "@singularity/kernel";
import { run } from "@singularity/sim";
import { signingDevice } from "../../../packages/sim/keys";
import { channelCap } from "../../../packages/connectors/channel";
import { paymentCap } from "../../../packages/connectors/payment";
import { graderActor, graderCap } from "../../../packages/server/contact-grader";
import { owner, submit } from "../actors";
import { setupDesk } from "../contact";
import { pages } from "../personas";
import space from "../space";
import { sandbox } from "./module";

export const modules = [...space.modules, sandbox];
export const names: Record<string, string> = { owner: "Arden Vale", crew: "Mika Fern", relief: "Ellis Reed" };
const staff = [
  "credential.issue",
  "identity.registerkey",
  "gate.approve",
  "sandbox.arrive",
  "sandbox.write",
  "sandbox.overview",
  "contact.report",
  "contact.conversation",
  "contact.takeover",
  "contact.reply",
  "contact.handback",
  "contact.resolve",
  "assignment.propose",
  "assignment.confirm",
  "gate.held",
  "page.read",
  "page.revise",
  "payment.request",
];
export function generation(dir: string) {
  const name = readFileSync(join(dir, "current"), "utf8");
  if (!/^desk-[a-zA-Z0-9]+$/.test(name)) throw new Error("Invalid sandbox directory.");
  return join(dir, name);
}
export async function initialize(dir: string, reset = false, now = new Date()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!reset && existsSync(join(dir, "current"))) throw new Error("Sandbox already initialized.");
  const folder = mkdtempSync(join(dir, "desk-"));
  const path = join(folder, "space.db");
  try {
    const key = signingDevice(generateKeyPairSync("ed25519").privateKey, "owner", "sandbox");
    const world = {
      name: "lantern-" + randomUUID(),
      userspace: modules,
      people: { owner: "owner" },
      calendar: { start: now.toISOString().slice(0, 10) },
      actors: [
        {
          ...owner,
          on: {},
          setup: async (ctx: Parameters<NonNullable<typeof owner.setup>>[0]) => owner.setup!({ ...ctx, key }),
        },
      ],
      borders: ["contact.reply", "quote.send", "booking.confirm"],
    };
    const result = await run(
      world,
      {
        world: world.name,
        name: "open",
        seed: 1,
        steps: [
          {
            actor: "owner",
            async run(ctx) {
              await submit(ctx, "role.set", { id: "desk", permits: staff });
              for (const id of Object.keys(names))
                await submit(ctx, "identity.assign", { id, roles: [id === "owner" ? "owner" : "staff", "desk"] });
              await setupDesk({ ...ctx, key }, "welcome", "visitor", pages, {
                generalReply: true,
                role: "desk",
                dailyReplies: 10000,
                expiresAt: new Date(now.getTime() + 3650 * 86400000).toISOString(),
                quoteLimit: 1000000,
              });
              for (const [id, cap] of [
                ["contact-grader", graderCap],
                ["checkout", paymentCap],
                [
                  "simulator",
                  [
                    "sandbox.arrive",
                    "inquiry.receive",
                    "quote.prepare",
                    "account.open",
                    "movement.post",
                    "payment.match",
                  ],
                ],
              ] as const) {
                await submit(ctx, "identity.register", { id, kind: graderActor.kind });
                await submit(ctx, "delegation.grant", { agent: id, principal: "owner", cap });
              }
              await submit(ctx, "delegation.grant", { agent: "inbox", principal: "owner", cap: channelCap });
              for (const [id, kind] of [
                ["clearing:checkout", "cash"],
                ["rental-due", "receivable"],
              ])
                await submit(ctx, "account.open", { id, kind, name: id }, "accounts");
            },
          },
        ],
      },
      1,
      { saveTo: path },
    );
    if (!result.report.passed)
      throw new Error(JSON.stringify(result.report.checks.filter((c) => c.findings.length)));
    const kernel = openKernel(path, modules);
    const tokens: Record<string, string> = {};
    try {
      for (const id of Object.keys(names)) {
        const privateKey = generateKeyPairSync("ed25519").privateKey;
        const device = signingDevice(privateKey, id, "staff-app");
        const registered = await kernel.intake({
          type: "identity.registerkey",
          id: randomUUID(),
          input: device.registration,
          actor: { kind: "person", id },
          principal: null,
          intent: null,
          expects: {},
        });
        if (registered.status !== "accepted") throw new Error("Device registration refused.");
        writeFileSync(join(folder, id + ".pem"), privateKey.export({ format: "pem", type: "pkcs8" }), {
          mode: 0o600,
        });
        const issued = await kernel.intake({
          type: "credential.issue",
          id: randomUUID(),
          input: { id: randomUUID(), identity: id },
          actor: { kind: "person", id },
          principal: null,
          intent: null,
          expects: {},
        });
        if (!isObject(issued) || !("token" in issued) || typeof issued.token !== "string")
          throw new Error("Credential refused.");
        tokens[id] = issued.token;
      }
    } finally {
      kernel.space.close();
    }
    writeFileSync(join(folder, "credentials.json"), JSON.stringify(tokens), { mode: 0o600 });
    const staged = join(dir, randomUUID());
    writeFileSync(staged, folder.slice(folder.lastIndexOf("/") + 1), { mode: 0o600 });
    renameSync(staged, join(dir, "current"));
    return tokens;
  } catch (e) {
    rmSync(folder, { recursive: true, force: true });
    throw e;
  }
}
