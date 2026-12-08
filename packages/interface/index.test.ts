import { expect, test } from "bun:test";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalDigest } from "@singularity/kernel";
import { operations, type Caller } from "./index";
import { serveHttp } from "./http";
import { sessionKernel } from "./fixtures/kernel";

const owner: Caller = { actor: { id: "owner", kind: "person" }, principal: null };
const agent: Caller = { actor: { id: "helper", kind: "agent" }, principal: "owner" };
const unknown: Caller = { actor: { id: "unknown", kind: "person" }, principal: null };
const reader: Caller = { actor: { id: "reader", kind: "person" }, principal: null };
const callers = [owner, agent, unknown, reader];

function subprocess(path: string, caller: Caller, file: string, args: string[], stdin = "") {
  const dir = import.meta.dir;
  return Bun.spawnSync([process.execPath, "--preload", join(dir, "fixtures/preload.ts"), join(dir, file), ...args], {
    env: { ...Bun.env, SNG_SPACE: path, SNG_ACTOR: JSON.stringify(caller.actor), SNG_PRINCIPAL: caller.principal ?? undefined },
    stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe",
  });
}

function rpc(path: string, who: Caller, messages: unknown[]) {
  const proc = subprocess(path, who, "mcp.ts", [], messages.map(m => typeof m === "string" ? m : JSON.stringify(m)).join("\n") + "\n");
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
  return proc.stdout.toString().trim().split("\n").map(line => JSON.parse(line));
}
function request(method: string, params = {}, id = 1) { return { jsonrpc: "2.0", id, method, params }; }

function mcpClient(path: string, caller: Caller) {
  const dir = import.meta.dir;
  const proc = Bun.spawn([process.execPath, "--preload", join(dir, "fixtures/preload.ts"), join(dir, "mcp.ts")], {
    env: { ...Bun.env, SNG_SPACE: path, SNG_ACTOR: JSON.stringify(caller.actor), SNG_PRINCIPAL: caller.principal ?? undefined },
    stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  const replies = createInterface({ input: Readable.from(proc.stdout), crlfDelay: Infinity })[Symbol.asyncIterator]();
  let id = 0;
  async function send(method: string, params: object) {
    proc.stdin.write(JSON.stringify(request(method, params, ++id)) + "\n");
    await proc.stdin.flush();
    const line = await replies.next();
    if (line.done) throw new Error("MCP connection closed.");
    const response = JSON.parse(line.value);
    expect(response.id).toBe(id);
    return response.result;
  }
  return {
    async initialize() {
      await send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    call: (name: string, args: unknown) => send("tools/call", { name, arguments: args }),
    async close() { proc.stdin.end(); expect(await proc.exited).toBe(0); },
  };
}

async function session(transport: "cli" | "http" | "mcp") {
  const dir = mkdtempSync(join(tmpdir(), "sng-parity-"));
  const path = join(dir, "session.db");
  const kernel = sessionKernel(path);
  kernel.bootstrap("owner");
  const api = operations(kernel);
  const http = serveHttp(api, req => callers.find(who => req.headers.get("Authorization") === who.actor.id) ?? null);
  const clients = new Map<Caller, ReturnType<typeof mcpClient>>();
  const transcript: unknown[] = [];
  async function call(name: string, args: unknown, caller = owner) {
    let result;
    switch (transport) {
      case "cli": {
        const proc = subprocess(path, caller, "cli.ts", ["--json", name, JSON.stringify(args)]);
        expect(proc.stderr.toString()).toBe("");
        result = JSON.parse(proc.stdout.toString());
        expect(proc.exitCode).toBe(result.status === "refused" ? 1 : 0);
        break;
      }
      case "http": {
        const res = await fetch(new URL(name, http.url), { method: "POST", headers: { Authorization: caller.actor.id }, body: JSON.stringify(args) });
        expect(res.status).toBe(200);
        result = await res.json();
        break;
      }
      case "mcp": {
        let client = clients.get(caller);
        if (!client) {
          client = mcpClient(path, caller);
          clients.set(caller, client);
          await client.initialize();
        }
        const response = await client.call(name, args);
        result = JSON.parse(response.content[0].text);
        expect(response.isError).toBe(result.status === "refused");
        break;
      }
    }
    transcript.push(result);
    return result;
  }
  let serial = 0;
  const envelope = (input: unknown) => ({ id: "cmd-" + ++serial, intent: { id: "goal" }, expects: {}, input });
  const command = (name: string, input: unknown) => call(name, envelope(input));
  try {
    const ops = api.list();
    expect(ops.length).toBe(kernel.commands.size + kernel.modules.reduce((sum, mod) => sum + (mod.queries?.size ?? 0), 0) + 8);
    for (const op of ops) {
      expect(op.permission).toBeTruthy();
      expect(op.description).toBeTruthy();
      expect(op.outputSchema).toHaveProperty("oneOf");
      const args = kernel.commands.has(op.name) ? envelope({}) : {};
      expect((await call(op.name, args, unknown)).code).toBe("actor_unknown");
    }
    expect((await command("intent.set", { id: "goal", goal: "Keep records", owner: "owner",
      why: "Track changes", check: "Review the log", whatWouldChange: "New facts" })).status).toBe("accepted");
    expect((await call("context.boot", {})).value).toMatchObject({ who: "owner", principal: null,
      entries: [{ type: "intent", item: { title: "Keep records" } }] });
    expect((await call("context.recall", { query: "records" })).value).toMatchObject([{ id: "intent:goal" }]);
    expect((await call("kernel.events", { afterSeq: -1 })).code).toBe("invalid_input");
    expect((await call("kernel.events", { afterSeq: 3 })).value.map((event: { seq: number }) => event.seq)).toEqual([4]);
    expect((await call("mandate.usage", {})).value).toEqual([]);
    expect((await call("seat.usage", {})).value).toEqual([]);
    await command("identity.register", { id: "helper", kind: "agent" });
    expect((await call("erp.ledger", {}, agent)).code).toBe("not_delegated");
    await command("delegation.grant", { agent: "helper", principal: "owner", cap: ["movement.post"] });
    expect((await call("erp.ledger", {}, agent)).code).toBe("outside_cap");
    expect((await call("account.open", { ...envelope({}), actor: owner.actor, principal: null }, agent)).code).toBe("invalid_input");
    expect((await command("currency.set", { currency: "GTQ" })).status).toBe("accepted");
    expect((await command("account.open", { id: "cash", kind: "cash", name: "Cash" })).status).toBe("accepted");
    await command("account.open", { id: "expense", kind: "general", name: "Expense" });
    expect((await call("erp.ledger", {})).value.accounts.cash.balance).toBe(0);
    expect((await call("erp.ledger", { throughSeq: 1 })).value.accounts).toEqual({});
    expect((await call("erp.ledger", { throughTime: "invalid" })).code).toBe("invalid_input");

    await command("page.create", { id: "notes", title: "Notes", body: "Private notes", readRoles: [] });
    expect((await call("page.read", { id: "notes" })).value.history[0].title).toBe("Notes");
    await command("identity.register", { id: "reader", kind: "person" });
    await command("role.set", { id: "reader", permits: ["page.read"] });
    await command("identity.assign", { id: "reader", roles: ["reader"] });
    expect((await call("page.read", { id: "notes" }, reader)).value).toBeNull();
    expect((await call("page.search", { query: "private" }, reader)).value).toEqual([]);
    await command("page.create", { id: "first", title: "Safety", body: "Drill", readRoles: ["reader"] });
    await command("page.create", { id: "second", title: "Training", body: "Safety", parent: "first", readRoles: ["reader"] });
    expect((await call("page.browse", { parent: "first" }, reader)).value).toEqual([{ id: "second", title: "Training" }]);
    const search = (caller = reader) => call("page.search", { query: "SAFETY" }, caller);
    expect((await search()).value).toEqual([
      { id: "first", title: "Safety", score: 2, snippet: "Drill" },
      { id: "second", title: "Training", score: 1, snippet: "Safety" },
    ]);
    expect((await call("page.search", { query: "  " }, reader)).value).toEqual([]);
    await command("page.setpermissions", { id: "first", readRoles: [] });
    expect((await search()).value).toEqual([{ id: "second", title: "Training", score: 1, snippet: "Safety" }]);
    await command("page.revise", { id: "second", title: "Training", body: "Updated" });
    expect((await search()).value).toEqual([]);
    await command("delegation.grant", { agent: "helper", principal: "owner", cap: ["page.read"] });
    expect((await search(agent)).value).toEqual([{ id: "first", title: "Safety", score: 2, snippet: "Drill" }]);
    await command("delegation.grant", { agent: "helper", principal: "owner", cap: ["movement.post"] });
    expect((await search(agent)).code).toBe("outside_cap");
    await command("delegation.revoke", { agent: "helper", principal: "owner" });
    expect((await search(agent)).code).toBe("not_delegated");
    await command("delegation.grant", { agent: "helper", principal: "owner", cap: ["movement.post"] });
    expect((await call("erp.ledger", {}, reader)).code).toBe("outside_role");
    for (const name of ["work.mine", "work.project", "work.overdue", "work.duesoon"]) {
      const args = name === "work.project" ? { id: "dispatch" } : {};
      expect((await call(name, args, reader)).code).toBe("outside_role");
      expect((await call(name, args)).value).toEqual(name === "work.project"
        ? { open: [], inProgress: [], done: [], cancelled: [] } : []);
    }
    // Views over the space's work show where tasks stand, never what they contain.
    await command("project.create", { id: "dispatch", title: "Dispatch" });
    await command("task.create", { id: "late-check", definitionOfDone: "Secret test procedure", project: "dispatch",
      dueAt: new Date(86_400_000).toISOString(), checklist: ["Hidden step"] });
    const listed = { id: "late-check", status: "open", intent: "goal", project: "dispatch", dueAt: new Date(86_400_000).toISOString(), steps: 1 };
    expect((await call("work.project", { id: "dispatch" })).value.open).toEqual([{ ...listed, stepsDone: 0 }]);
    expect((await call("work.duesoon", {})).value).toEqual([listed]);
    expect(JSON.stringify((await call("work.project", { id: "dispatch" })).value)).not.toContain("Secret");

    // Derive a repeatable test key from a public seed.
    const seed = new Bun.CryptoHasher("sha256").update("public interface parity fixture").digest();
    const key = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]) });
    const publicKey = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
    await command("identity.registerkey", { id: "owner", device: "test", publicKey });
    const payment = { id: "payment", amount: 7, credit: "cash", debit: "expense" };
    const expired = { ...envelope(payment), expiresAt: new Date(0).toISOString() };
    expect(await call("movement.post", expired, agent)).toEqual({ status: "held" });
    const post = { ...envelope(payment), expiresAt: new Date(1).toISOString() };
    expect(await call("movement.post", post, agent)).toEqual({ status: "held" });
    const waiting = (await call("gate.held", {})).value;
    expect(waiting).toHaveLength(1);
    const [held] = waiting;
    expect(held.command.id).toBe(post.id);
    expect(held.command.actor).toEqual(agent.actor);
    expect(held.command.principal).toBe(agent.principal);
    const signature = sign(null, approvalDigest(held.spaceId, held.command), key).toString("base64");
    const proof = { held: post.id, signature, device: "test" };
    expect((await call("gate.approve", envelope(proof), agent)).code).toBe("approval_invalid");
    expect((await command("gate.approve", { ...proof, signature: "" })).code).toBe("approval_invalid");
    expect((await command("gate.approve", proof)).status).toBe("accepted");
    expect((await command("gate.approve", proof)).code).toBe("gate_closed");
    expect((await call("gate.held", {})).value).toEqual([]);
    expect((await call("erp.ledger", {})).value.accounts.cash.balance).toBe(-7);
    expect((await call("kernel.verifyLog", {})).value).toEqual({ ok: true });
    expect((await call("kernel.catalog", {})).value).toContainEqual(expect.objectContaining({ type: "movement.posted" }));
    return transcript;
  } finally {
    for (const client of clients.values()) await client.close();
    await http.stop(true); kernel.space.close(); rmSync(dir, { recursive: true }); }
}

test("CLI, HTTP and MCP return the same events, projections, refusals and signed approval", async () => {
  const expected = await session("cli");
  expect(await session("http")).toEqual(expected);
  expect(await session("mcp")).toEqual(expected);
}, 30000);

test("discovery lists the table and malformed transport requests fail", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sng-discovery-"));
  const path = join(dir, "session.db");
  const kernel = sessionKernel(path);
  const api = operations(kernel);
  const http = serveHttp(api, req => req.headers.has("Authorization") ? owner : null);
  try {
    const [init, list, parse, invalid, method, unknown] = rpc(path, owner, [request("initialize"),
      { jsonrpc: "2.0", method: "notifications/initialized" }, request("tools/list"), "{", {}, request("other"), request("tools/call", { name: "missing" })]);
    expect(init.result.capabilities).toEqual({ tools: {} });
    expect(list.result.tools).toEqual(api.list().map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
    expect([parse, invalid, method, unknown].map(reply => reply.error.code)).toEqual([-32700, -32600, -32601, -32602]);
    const help = subprocess(path, owner, "cli.ts", ["--help"]).stdout.toString();
    for (const op of api.list()) expect(help).toContain(op.name);
    expect((await fetch(new URL("missing", http.url))).status).toBe(401);
    expect((await fetch(new URL("missing", http.url), { headers: { Authorization: "test" } })).status).toBe(404);
    const url = new URL("gate.held", http.url);
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { Authorization: "test" } })).status).toBe(405);
    expect((await fetch(url, { method: "POST" })).status).toBe(401);
    expect((await fetch(url, { method: "POST", headers: { Authorization: "test" }, body: "{" })).status).toBe(400);
  } finally { await http.stop(true); kernel.space.close(); rmSync(dir, { recursive: true }); }
});
