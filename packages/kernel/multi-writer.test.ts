import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isBusy, openKernel, type Command, type CommandResult } from "./index";

function command(id: string): Command {
  return { id, type: "role.set", actor: { kind: "person", id: "owner" }, principal: null,
    intent: null, expects: {}, input: { id, permits: [] } };
}

test("a busy command leaves no receipt and decides at the time the lock becomes available", async () => {
  const dir = mkdtempSync(join(tmpdir(), "busy-"));
  const path = join(dir, "space.db");
  let time = 0;
  const kernel = openKernel(path, [], { clock: () => new Date(time) });
  const lock = new Database(path);
  try {
    kernel.bootstrap("owner");
    lock.run("BEGIN IMMEDIATE");
    const request = command("retry");
    const waiting = kernel.intake(request);
    expect(waiting).toBeInstanceOf(Promise);
    expect(kernel.space.readTransaction(() => kernel.space.head())).toBe(3);
    expect(await waiting).toMatchObject({ status: "refused", code: "space_busy" });
    expect(kernel.space.commandReceipt(request.id)).toBeNull();
    expect(kernel.space.eventsOfCommand(request.id)).toEqual([]);

    const retry = kernel.intake(request);
    time = 1000;
    lock.run("ROLLBACK");
    const result = await retry;
    expect(result).toMatchObject({ status: "accepted", events: [{ at: new Date(time).toISOString() }] });
    expect(await kernel.intake(request)).toEqual(result);
    expect(kernel.space.head()).toBe(4);
  } finally {
    lock.close();
    kernel.space.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent processes account for every command and share retry receipts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "writers-"));
  const path = join(dir, "space.db");
  const kernel = openKernel(path, []);
  const count = 100;
  // Each process submits its own commands and races the others on identical requests.
  const program = `
    import { openKernel } from "@singularity/kernel";
    const [path, requests] = process.argv.slice(1);
    const kernel = openKernel(path, []);
    const results = [];
    for (const request of JSON.parse(requests)) results.push(await kernel.intake(request));
    kernel.space.close();
    console.log(JSON.stringify(results));
  `;
  const batches = Array.from({ length: 3 }, (_, writer) => Array.from({ length: count }, (_, n) =>
    command((n % 4 === 0 ? "shared" : writer) + "-" + n)));
  const children = [];
  try {
    kernel.bootstrap("owner");
    for (const batch of batches) {
      children.push(Bun.spawn([process.execPath, "-e", program, path, JSON.stringify(batch)],
        { cwd: import.meta.dir, stdout: "pipe", stderr: "inherit" }));
    }
    const reports = await Promise.all(children.map(async child => {
      const output = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      return JSON.parse(output) as CommandResult[];
    }));
    const accepted = new Map<string, CommandResult>();
    const submitted = new Set<string>();
    for (const [writer, results] of reports.entries()) {
      expect(results).toHaveLength(count);
      for (const [n, result] of results.entries()) {
        const { id } = batches[writer][n];
        submitted.add(id);
        if (result.status === "refused") {
          expect(result.code).toBe("space_busy");
        } else {
          expect(result).toMatchObject({ status: "accepted", events: [{ command: id }] });
          if (accepted.has(id)) expect(accepted.get(id)).toEqual(result);
          accepted.set(id, result);
        }
      }
    }
    // Every writer gets commands through, so a run where everything was refused cannot pass.
    for (const results of reports) expect(results.some(result => result.status === "accepted")).toBe(true);
    expect(kernel.space.head()).toBe(3 + accepted.size);
    for (const id of submitted) {
      const receipt = kernel.space.commandReceipt(id);
      if (accepted.has(id)) {
        expect(JSON.parse(receipt!.result)).toEqual(accepted.get(id)!);
        expect(await kernel.intake(command(id))).toEqual(accepted.get(id)!);
      } else {
        expect(receipt).toBeNull();
        expect(await kernel.intake(command(id))).toHaveProperty("status", "accepted");
      }
      expect(kernel.space.eventsOfCommand(id)).toHaveLength(1);
    }
    expect(kernel.space.head()).toBe(3 + submitted.size);
    expect(kernel.space.verifyLog()).toEqual({ ok: true });
  } finally {
    for (const child of children) child.kill();
    await Promise.all(children.map(child => child.exited));
    kernel.space.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("writes outside intake wait for the lock instead of failing, within their time limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "writers-"));
  const path = join(dir, "space.db");
  const kernel = openKernel(path, []);
  const other = new Database(path);
  try {
    kernel.bootstrap("owner");
    const watch = kernel.space.subscribe("watch", ["identity.registered"]);
    const first = watch.next()!;
    // Another process holds the write lock for a while, as a busy command line would.
    other.run("BEGIN IMMEDIATE");
    const started = performance.now();
    setTimeout(() => other.run("COMMIT"), 300);
    await kernel.space.writeWhenFree(() => watch.acknowledge(first.seq));
    expect(performance.now() - started).toBeGreaterThanOrEqual(250);
    expect(watch.next()?.seq).not.toBe(first.seq);
    // With a time limit, a lock that is never released ends in a busy error, not a hang.
    other.run("BEGIN IMMEDIATE");
    const error = await kernel.space.writeWhenFree(() => kernel.space.subscribe("late", ["role.set"]), { timeoutMs: 100 }).catch(e => e);
    expect(isBusy(error)).toBe(true);
    // A stop signal ends the wait at once.
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    const began = performance.now();
    await expect(kernel.space.writeWhenFree(() => kernel.space.subscribe("late", ["role.set"]), { signal: stop.signal }))
      .rejects.toThrow("Stopped while waiting");
    expect(performance.now() - began).toBeLessThan(1000);
    other.run("ROLLBACK");
  } finally {
    other.close();
    kernel.space.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a busy error after work started is never retried", async () => {
  const dir = mkdtempSync(join(tmpdir(), "writers-"));
  const kernel = openKernel(join(dir, "space.db"), []);
  try {
    kernel.bootstrap("owner");
    // Inside the write, a step meets a genuinely busy database after work has started.
    const elsewhere = join(dir, "elsewhere.db");
    const holder = new Database(elsewhere);
    holder.run("CREATE TABLE t (x)");
    holder.run("BEGIN IMMEDIATE");
    const blocked = new Database(elsewhere);
    blocked.run("PRAGMA busy_timeout = 0");
    let attempts = 0;
    try {
      const error = await kernel.space.writeWhenFree(() => { attempts++; blocked.run("INSERT INTO t VALUES (1)"); }).catch(e => e);
      expect(isBusy(error)).toBe(true);
      expect(attempts).toBe(1);
    } finally { blocked.close(); holder.run("ROLLBACK"); holder.close(); }
  } finally {
    kernel.space.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
