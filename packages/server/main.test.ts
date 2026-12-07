import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { runtime } from "../interface/runtime";
import { initialize } from "./storage";

test("serve rejects an empty port before opening the space", () => {
  const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "main.ts"), "serve", "."], {
    env: { ...process.env, SNG_PORT: "" },
  });
  expect(child.exitCode).toBe(1);
  expect(child.stderr.toString()).toContain("SNG_PORT must be an integer");
});

test("SIGTERM drains a partial request and the next process delivers pending gates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "service-"));
  const path = join(dir, "space.db");
  const actor = { kind: "person", id: "owner" } as const;
  function start() {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "serve", dir], {
      env: { ...process.env, SNG_PORT: "0", SNG_BIND: "127.0.0.1" }, stdout: "pipe",
    });
    const lines = createInterface({ input: Readable.from(child.stdout) })[Symbol.asyncIterator]();
    async function line() {
      const result = await lines.next();
      if (result.done) throw new Error("Service exited before writing the expected line.");
      return result.value;
    }
    return { child, line };
  }
  initialize(dir);
  let service: ReturnType<typeof start> | undefined;
  try {
    const app = runtime(path);
    let token: string;
    try {
      app.kernel.bootstrap("owner");
      const result = await app.kernel.intake({ type: "credential.issue", id: "issue", intent: null, expects: {},
        actor, principal: null, input: { id: "session", identity: "owner" } });
      if (result.status !== "accepted" || !result.token) throw new Error("Expected a token.");
      token = result.token;
    } finally { app.close(); }

    service = start();
    const ready = await service.line();
    const url = new URL(ready.replace("Listening on ", ""));
    const socket = createConnection(Number(url.port), url.hostname);
    try {
      await once(socket, "connect");
      let response = "";
      socket.setEncoding("utf8").on("data", chunk => { response += chunk; });
      const closed = once(socket, "close");
      socket.write("POST /kernel.verifyLog HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer " + token +
        "\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{");
      expect((await fetch(new URL("health", url))).status).toBe(204);
      service.child.kill("SIGTERM");
      // Wait for the listener to close while the first request still lacks its last byte.
      for (let i = 0; ; i++) {
        try { await fetch(new URL("health", url), { keepalive: false }); } catch { break; }
        if (i >= 100) throw new Error("Listener stayed open.");
        await Bun.sleep(10);
      }
      socket.write("}");
      await closed;
      expect(response).toContain("200 OK");
      expect(response).toContain('"ok":true');
      expect(await service.child.exited).toBe(0);
    } finally { socket.destroy(); }

    const offline = runtime(path);
    let seq: number;
    try {
      seq = offline.kernel.space.append({ type: "gate.held", stream: "gate:pending", v: 1, actor,
        principal: null, intent: null, command: "pending", data: { command: { id: "pending" } } }).seq;
    } finally { offline.close(); }
    service = start();
    expect(await service.line()).toStartWith("Listening on ");
    expect(JSON.parse(await service.line())).toEqual({ type: "gate.held", seq });
    service.child.kill("SIGTERM");
    expect(await service.child.exited).toBe(0);
    const reopened = runtime(path);
    try { expect(reopened.kernel.space.subscribe("server.gates", ["gate.held"]).next()).toBeUndefined(); }
    finally { reopened.close(); }
  } finally {
    if (service && service.child.exitCode === null) {
      service.child.kill("SIGKILL");
      await service.child.exited;
    }
    rmSync(dir, { recursive: true });
  }
});

test("the service waits out another process holding the write lock past SQLite's own wait", async () => {
  const dir = mkdtempSync(join(tmpdir(), "service-busy-"));
  const path = join(dir, "space.db");
  initialize(dir);
  const app = runtime(path);
  try { app.kernel.bootstrap("owner"); } finally { app.close(); }
  const other = new Database(path);
  other.run("BEGIN IMMEDIATE");
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "serve", dir], {
    env: { ...process.env, SNG_PORT: "0", SNG_BIND: "127.0.0.1" }, stdout: "pipe", stderr: "pipe",
  });
  try {
    // Longer than SQLite's five-second wait, which used to end the service with "database is locked".
    await Bun.sleep(6_000);
    expect(child.exitCode).toBeNull();
    other.run("COMMIT");
    const lines = createInterface({ input: Readable.from(child.stdout) })[Symbol.asyncIterator]();
    expect((await lines.next()).value).toStartWith("Listening on ");
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    other.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
