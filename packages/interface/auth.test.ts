import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKernel } from "@singularity/kernel";
import { serveHttp } from "./http";

test("HTTP limits tokens and peer addresses and contains operation failures", async () => {
  const api = {
    list: () => [{ name: "read", description: "", permission: "", inputSchema: {}, outputSchema: {} }],
    call: async () => { throw new Error("private detail"); },
  };
  const http = serveHttp(api, req => req.headers.has("Authorization") ?
    { actor: { kind: "person", id: "reader" }, principal: null } : null, 0, { address: 5, token: 1 });
  const call = (token: string) => fetch(new URL("read", http.url), {
    method: "POST", headers: { Authorization: token, "X-Forwarded-For": token }, body: "{}",
  });
  try {
    const health = new URL("health", http.url);
    const ready = await fetch(health);
    expect(ready.status).toBe(204);
    expect(await ready.text()).toBe("");
    const error = await call("first");
    expect(error.status).toBe(500);
    expect(await error.json()).toEqual({ error: "Internal error." });
    const limited = await call("first");
    expect(limited.status).toBe(429);
    expect(await limited.json()).toHaveProperty("error");
    expect((await call("second")).status).toBe(500);
    expect((await fetch(http.url)).status).toBe(401);
    const address = await call("third");
    expect(address.status).toBe(429);
    expect((await fetch(health)).status).toBe(429);
    expect(await address.json()).toHaveProperty("error");
  } finally {
    await http.stop(true);
  }
});

test("the HTTP process uses credentials issued and revoked through the CLI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sng-auth-"));
  const path = join(dir, "space.db");
  const kernel = openKernel(path, []);
  kernel.bootstrap("owner");
  const env = { ...Bun.env, SNG_SPACE: path, SNG_PORT: "0" };
  const command = (name: string, input: object) => {
    const args = { id: crypto.randomUUID(), intent: null, expects: {}, input };
    const proc = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), "--json", name, JSON.stringify(args)], {
      env: { ...env, SNG_ACTOR: JSON.stringify({ id: "owner", kind: "person" }), SNG_PRINCIPAL: undefined },
    });
    expect(proc.exitCode).toBe(0);
    return JSON.parse(proc.stdout.toString());
  };
  const server = Bun.spawn([process.execPath, join(import.meta.dir, "http.ts")], { env, stdout: "pipe" });
  try {
    command("identity.register", { id: "worker", kind: "code" });
    command("delegation.grant", { agent: "worker", principal: "owner", cap: ["kernel.verifyLog"] });
    const { token } = command("credential.issue", { id: "session", identity: "worker", principal: "owner" });
    expect(typeof token).toBe("string");
    expect(JSON.stringify(kernel.space.read())).not.toContain(token);
    const line = await server.stdout.getReader().read();
    const url = new URL(new TextDecoder().decode(line.value).trim().replace("Listening on ", ""));
    const call = (name: string, body = "{}", bearer = token) => fetch(new URL(name, url), {
      method: "POST", body, headers: { Authorization: "Bearer " + bearer },
    });
    expect((await fetch(new URL("missing", url))).status).toBe(401);
    expect((await call("kernel.verifyLog", "{}", token + "x")).status).toBe(401);
    expect(await (await call("kernel.verifyLog")).json()).toEqual({ value: { ok: true } });
    expect(await (await call("kernel.events")).json()).toMatchObject({ code: "outside_cap" });
    const large = await call("kernel.verifyLog", " ".repeat(65537));
    expect(large.status).toBe(413);
    expect(await large.json()).toHaveProperty("error");
    const streamed = await fetch(new URL("kernel.verifyLog", url), {
      method: "POST", headers: { Authorization: "Bearer " + token },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(32768));
          controller.enqueue(new Uint8Array(32769));
          controller.close();
        },
      }),
    });
    expect(streamed.status).toBe(413);
    expect(await streamed.json()).toHaveProperty("error");
    command("credential.revoke", { id: "session" });
    expect((await call("kernel.verifyLog")).status).toBe(401);
  } finally {
    server.kill();
    await server.exited;
    kernel.space.close();
    rmSync(dir, { recursive: true });
  }
});
