import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { isObject, openKernel, kernelRecords } from "@singularity/kernel";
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
  "gate.discard",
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
export async function prepare(dir: string, reset = false, now = new Date()) {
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
              await submit(ctx, "role.set", {
                id: "desk",
                permits: [...staff, "identity.registerkey", "credential.issue"],
              });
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
      const trimmed = await kernel.intake({
        type: "role.set",
        id: randomUUID(),
        actor: { kind: "person", id: "owner" },
        principal: null,
        intent: null,
        expects: {},
        input: { id: "desk", permits: staff },
      });
      if (trimmed.status !== "accepted") throw new Error("Could not finish provisioning.");
    } finally {
      kernel.space.close();
    }
    writeFileSync(join(folder, "credentials.json"), JSON.stringify(tokens), { mode: 0o600 });
    return {
      folder,
      tokens,
      activate() {
        const staged = join(dir, randomUUID());
        writeFileSync(staged, folder.slice(folder.lastIndexOf("/") + 1), { mode: 0o600 });
        renameSync(staged, join(dir, "current"));
      },
    };
  } catch (e) {
    rmSync(folder, { recursive: true, force: true });
    throw e;
  }
}
export async function initialize(dir: string, reset = false, now = new Date()) {
  const ready = await prepare(dir, reset, now);
  ready.activate();
  return ready.tokens;
}

// The temporary issue permission exists only inside the local SQLite transaction.
function activeLinks(folder: string, kernel: ReturnType<typeof openKernel>) {
  const read = (file: string) => JSON.parse(readFileSync(join(folder, file), "utf8")) as Record<string, string>;
  const tokens = read("credentials.json");
  for (const id of Object.keys(names))
    if (!kernel.authenticate(tokens[id]) && existsSync(join(folder, "credentials.previous.json"))) {
      const prior = read("credentials.previous.json")[id];
      if (kernel.authenticate(prior)) tokens[id] = prior;
    }
  return tokens;
}
export function links(dir: string) {
  const folder = generation(dir),
    kernel = openKernel(join(folder, "space.db"), modules);
  try {
    return kernel.space.readTransaction(() => activeLinks(folder, kernel));
  } finally {
    kernel.space.close();
  }
}
export function rotate(dir: string, id: string) {
  if (!Object.hasOwn(names, id)) throw new Error("Choose owner, crew or relief.");
  const folder = generation(dir),
    file = join(folder, "credentials.json");
  const kernel = openKernel(join(folder, "space.db"), modules);
  try {
    return kernel.space.transaction(() => {
      const tokens = activeLinks(folder, kernel);
      const previous = JSON.stringify(tokens);
      const command = (actor: string, type: string, input: object) => {
        const result = kernel.intake(
          {
            actor: { kind: "person", id: actor },
            principal: null,
            type,
            input,
            intent: null,
            expects: {},
            id: randomUUID(),
          },
          { wait: false },
        );
        if (result instanceof Promise || result.status !== "accepted")
          throw new Error("Could not rotate credential.");
        return result;
      };
      const old = kernel.space.read({ stream: "credential:" + tokens[id].split(".")[0] }).at(0)?.data as {
        id: string;
      };
      const roles = kernelRecords(kernel.space).identity(id)!.roles;
      command("owner", "role.set", { id: "sandbox-link-issuer", permits: ["credential.issue"] });
      command("owner", "identity.assign", { id, roles: [...roles, "sandbox-link-issuer"] });
      const issued = command(id, "credential.issue", { id: randomUUID(), identity: id });
      command("owner", "credential.revoke", { id: old.id });
      command("owner", "identity.assign", { id, roles });
      tokens[id] = issued.token!;
      const staged = file + "." + randomUUID();
      writeFileSync(staged, JSON.stringify(tokens), { mode: 0o600 });
      // A crash between the filesystem rename and SQLite commit leaves the previous link usable.
      const recovery = join(folder, "credentials.previous.json");
      writeFileSync(staged + ".previous", previous, { mode: 0o600 });
      renameSync(staged + ".previous", recovery);
      renameSync(staged, file);
      return { [id]: tokens[id] };
    });
  } finally {
    kernel.space.close();
  }
}
export async function updateDeskRole(kernel: ReturnType<typeof openKernel>) {
  const permits = kernelRecords(kernel.space).role("desk")?.permits ?? [];
  if (!permits.includes("identity.registerkey") && !permits.includes("credential.issue")) return;
  const result = await kernel.intake({
    type: "role.set",
    actor: { kind: "person", id: "owner" },
    id: randomUUID(),
    principal: null,
    intent: null,
    expects: {},
    input: {
      id: "desk",
      permits: [
        ...new Set([
          ...permits.filter((p) => p !== "credential.issue" && p !== "identity.registerkey"),
          "gate.discard",
        ]),
      ],
    },
  });
  if (result.status !== "accepted") throw new Error("Could not update staff permissions.");
}
