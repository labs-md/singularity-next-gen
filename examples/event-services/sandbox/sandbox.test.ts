import { expect, test, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialize, generation, modules } from "./setup";
import { openKernel } from "@singularity/kernel";
import { visitor, overview } from "./module";
import { pages } from "../personas";
import { catalogEditor } from "./desk";
import { serve } from "./server";
import { rehearse } from "../rehearsal";
import { openDesk } from "./desk";
import { verdicts } from "../contact-score";

test("real channel, resumed personas, staff takeover, provider settlement and rehearsal scores", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lantern-test-"));
  let time = Date.parse("2027-01-05T09:00:00Z");
  const now = () => new Date(time);
  const tokens = await initialize(dir, false, now());
  const start = () => serve(dir, 0, { now, pace: 900000, automatic: false });
  let app = await start();
  async function call(op: string, data: Record<string, string> = {}, token = tokens.crew) {
    const response = await fetch(new URL("/desk", app.server.url), {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ op, ...data }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  }
  async function advance() {
    time += 4000;
    await app.tick();
  }
  try {
    await advance();
    await app.close();
    app = await start();
    await advance();
    const db = openKernel(join(generation(dir), "space.db"), modules, { clock: now });
    try {
      for (let i = 0; i < 19; i++) {
        await call("arrive");
        for (let j = 0; j < 4; j++) await advance();
      }
      const score = await call("view", { view: "score" });
      for (let i = 0; i < 20; i++) {
        const p = visitor(i).persona;
        const simulation = await rehearse(p);
        const verdict = verdicts.find((v) => simulation.counts[v]);
        expect(score.html).toContain(p.id + "/1 · " + verdict);
      }
      expect(score.html).toContain("customer asked");
      time += 901000;
      const inbox = await call("view", { view: "inbox" });
      const id = inbox.html.match(/view=conversation&amp;id=([a-f0-9]+)/)?.[1];
      expect(id).toBeTruthy();
      // A person can have the operation permissions without belonging to the handover role.
      const admin = (type: string, input: object) =>
        db.intake({
          actor: { id: "owner", kind: "person" },
          principal: null,
          type,
          input,
          id: crypto.randomUUID(),
          intent: null,
          expects: {},
        });
      await admin("role.set", {
        id: "visitor-desk",
        permits: ["contact.conversation", "assignment.propose", "assignment.confirm", "contact.takeover"],
      });
      await admin("identity.assign", { id: "relief", roles: ["visitor-desk"] });
      const beforeRefusal = db.space.head();
      await expect(call("take", { id }, tokens.relief)).rejects.toThrow();
      expect(db.space.head()).toBe(beforeRefusal);
      await admin("identity.assign", { id: "relief", roles: ["staff", "desk"] });
      await call("take", { id });
      const assignmentCount = db.space.eventsOfType("assignment.proposed").length;
      await expect(call("take", { id }, tokens.relief)).rejects.toThrow("no longer available");
      expect(db.space.eventsOfType("assignment.proposed")).toHaveLength(assignmentCount);
      const view = () => call("view", { view: "conversation", id });
      expect((await view()).html).toContain("Review reply");
      await call("payment", { id, amount: "12.50" });
      await call("reply", { id, text: "You can pay here: {checkout}" });
      const held = (await call("view", { view: "inbox" })).html.match(
        /data-op="approve"><input type="hidden" name="id" value="([^"]+)"/,
      );
      const preview = (await call("view", { view: "inbox" })).html;
      expect(preview).toContain("Discard");
      await expect(call("discard", { id: held[1] }, tokens.relief)).rejects.toThrow();
      await call("discard", { id: held[1] });
      await expect(call("approve", { id: held[1] })).rejects.toThrow("unavailable");
      await call("reply", { id, text: "Pay here: {checkout}" });
      const current = (await call("view", { view: "inbox" })).html.match(
        /data-op="approve"><input type="hidden" name="id" value="([^"]+)"/,
      );
      await call("approve", { id: current[1] });
      await advance();
      const incoming = db.space.read({ stream: "contact:" + id }).filter((e) => e.type === "contact.received");
      expect(incoming.at(-1)?.data).toMatchObject({ message: expect.stringContaining(":3-") });
      const html = (await view()).html;
      expect(html).toContain("delivered");
      expect(html).toContain("Open checkout");
      const checkout = new URL(html.match(/href="(\/checkout\/[a-f0-9-]+)"/)[1], app.server.url);
      async function pay(result: string) {
        return (
          await fetch(checkout, {
            method: "POST",
            headers: { origin: checkout.origin },
            body: new URLSearchParams({ result }),
          })
        ).text();
      }
      const sameSite = await fetch(checkout, {
        method: "POST",
        headers: { "sec-fetch-site": "same-origin" },
        body: new URLSearchParams({ result: "failed" }),
      });
      expect(sameSite.ok).toBe(true);
      expect(await pay("failed")).toContain("Payment declined");
      expect(await pay("succeeded")).toContain("Payment complete");
      expect(await pay("succeeded")).toContain("Payment complete");
      expect((await view()).html).toContain("Paid");
      await expect(call("reset")).rejects.toThrow();
      await call("handback", { id });
      await advance();
      const messages = db.space
        .read({ stream: "contact:" + id })
        .filter((e) => e.type === "contact.received")
        .map((e) => (e.data as { message: string }).message);
      expect(messages).toHaveLength(new Set(messages).size);
      expect(messages.some((m) => m.includes(":3-"))).toBe(true);
      const page = (await call("view", { view: "page", id: "collection" })).html;
      const version = page.match(/name="version" value="(\d+)"/)[1];
      const revision = {
        id: "collection",
        version,
        title: "Collection",
        body: "Collect equipment at the side entrance by the garden.",
      };
      await call("revise", revision);
      await expect(call("revise", revision)).rejects.toThrow("changed");
      expect((await call("view", { view: "page", id: "quote" })).html).not.toContain("minor units");
      await call("write", { customer: "Orchid", text: "Where do I pick the gear up?" });
      await advance();
      expect((await call("view", { view: "customer", id: "Orchid" })).html).toContain("side entrance");
      const catalog = await call("view", { view: "page", id: "quote" });
      const versionQuote = catalog.html.match(/name="version" value="(\d+)"/)[1];
      const edited = catalogEditor(pages.quote, "GTQ");
      await call("revise", { id: "quote", title: "Quote", version: versionQuote, body: edited });
      expect((db.space.eventsOfType("page.revised").at(-1)!.data as { body: string }).body).toBe(pages.quote);
      for (const perm of ["credential.issue", "identity.registerkey"])
        expect(db.checkPermission({ id: "crew", kind: "person" }, null, perm)).toBeDefined();
      const cli = Bun.spawnSync([process.execPath, "run", "sandbox", "links", dir, "--rotate", "relief"], {
        cwd: join(import.meta.dir, "../../.."),
        env: { ...process.env, SNG_SANDBOX_ORIGIN: "https://desk.example" },
      });
      expect(cli.exitCode).toBe(0);
      const link = cli.stdout
        .toString()
        .trim()
        .match(/^Ellis Reed \(relief\)  https:\/\/desk\.example\/#(.+)$/);
      expect(Boolean(link)).toBe(true);
      const fresh = { relief: link![1] };
      await expect(call("view", {}, tokens.relief)).rejects.toThrow("sign-in");
      expect((await call("view", {}, fresh.relief)).name).toBe("Ellis Reed");
    } finally {
      db.space.close();
    }
    const { token } = await call("reset", {}, tokens.owner);
    await expect(call("view")).rejects.toThrow("sign-in");
    expect((await call("view", {}, token)).html).toContain("No handovers waiting");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);
test("catalog amounts accept the space currency, whole units and tenths", () => {
  const source = 'Quote prices in minor units: 2400 minor units, 2450 minor units. {"one":2400,"two":2450}';
  const shown = catalogEditor(source, "USD");
  expect(shown).toContain("USD");
  const edited = shown.replaceAll(/USD\s*24\.00/g, "USD 24").replace(/"USD\s*24\.50"/, '"24.5"');
  expect(catalogEditor(edited, "USD", true)).toBe(source);
});
test("a saved catalog restates its own prices and leaves other numbers alone", () => {
  const source =
    'Quote prices in minor units: 2400 minor units, 3600 minor units. Open 9 to 17 daily, deposit: 50 percent. {"one":2400,"two":3600}';
  const edited = catalogEditor(source, "GTQ").replace(/"GTQ\s*24\.00"/, '"25.50"');
  expect(catalogEditor(edited, "GTQ", true)).toBe(
    'Quote prices in minor units: 2550 minor units, 3600 minor units. Open 9 to 17 daily, deposit: 50 percent. {"one":2550,"two":3600}',
  );
});
test("warm inbox and customer scheduling only read new events across days", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lantern-cost-"));
  let ms = Date.parse("2027-01-05");
  const now = () => new Date(ms);
  await initialize(dir, false, now());
  const app = await openDesk(dir, now, 86400000);
  const space = app.kernel.space;
  try {
    const reads = spyOn(space, "read"),
      latest = spyOn(space, "readLatest"),
      typed = spyOn(space, "eventsOfType");
    for (let day = 0; day < 5; day++) {
      ms += 86400000;
      await app.tick();
      ms += 4000;
      await app.tick();
      overview(space, "inbox");
      reads.mockClear();
      latest.mockClear();
      typed.mockClear();
      await app.tick();
      overview(space, "inbox");
      // One new arrival forces the projection forward. A warm inbox reads exactly that suffix.
      await app.command({ actor: { kind: "person", id: "owner" }, principal: null }, "sandbox.arrive", {});
      reads.mockClear();
      latest.mockClear();
      typed.mockClear();
      overview(space, "inbox");
      expect(
        reads.mock.results.reduce((n, r) => n + (r.type === "return" ? r.value.length : 0), 0),
      ).toBeLessThanOrEqual(1);
      expect(reads.mock.calls.some(([range]) => !range?.stream && !range?.afterSeq)).toBe(false);
      expect(latest.mock.calls.some(([range]) => !range?.stream && !range?.afterSeq)).toBe(false);
      expect(typed.mock.calls.map(([type]) => type)).not.toContain("sandbox.arrived");
    }
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("failed replacement startup keeps the serving and on-disk generation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lantern-reset-"));
  const tokens = await initialize(dir);
  const app = await serve(dir, 0, { automatic: false });
  const pace = Bun.env.SNG_SANDBOX_PACE_MS;
  try {
    const original = generation(dir);
    Bun.env.SNG_SANDBOX_PACE_MS = "invalid";
    const call = (op: string) =>
      fetch(new URL("/desk", app.server.url), {
        method: "POST",
        headers: { authorization: "Bearer " + tokens.owner },
        body: JSON.stringify({ op }),
      });
    expect((await call("reset")).ok).toBe(false);
    expect(generation(dir)).toBe(original);
    expect((await call("view")).ok).toBe(true);
  } finally {
    if (pace === undefined) delete Bun.env.SNG_SANDBOX_PACE_MS;
    else Bun.env.SNG_SANDBOX_PACE_MS = pace;
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("configured HTTPS origin controls links and checkout form submissions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lantern-origin-"));
  const tokens = await initialize(dir);
  const publicURL = new URL("https://desk.example");
  const old = Bun.env.SNG_SANDBOX_ORIGIN;
  Bun.env.SNG_SANDBOX_ORIGIN = publicURL.origin;
  let app;
  try {
    app = await serve(dir, 0, { automatic: false });
    const local = app.server.url.origin;
    expect((await fetch(local)).status).toBe(403);
    const headers = { host: publicURL.host, authorization: "Bearer " + tokens.owner };
    const call = (data: object) => fetch(local + "/desk", { method: "POST", headers, body: JSON.stringify(data) });
    expect((await call(null as unknown as object)).status).toBe(400);
    expect(await (await call({ op: "unknown" })).text()).not.toContain("null is not an object");
    await call({ op: "write", customer: "Maple", text: "Repair this speaker?" });
    await app.tick();
    await app.tick();
    const { html } = await (await call({ op: "view", view: "inbox" })).json();
    const id = html.match(/view=conversation&amp;id=([a-f0-9]+)/)[1];
    expect((await call({ op: "take", id })).ok).toBe(true);
    expect((await call({ op: "payment", id, amount: "21" })).ok).toBe(true);
    const db = openKernel(join(generation(dir), "space.db"), modules);
    let url;
    try {
      url = new URL((db.space.eventsOfType("payment.linked").at(-1)!.data as { url: string }).url);
    } finally {
      db.space.close();
    }
    expect(url.origin).toBe(publicURL.origin);
    const post = (origin: string) =>
      fetch(local + url.pathname, {
        method: "POST",
        headers: { ...headers, origin },
        body: new URLSearchParams({ result: "failed" }),
      });
    expect((await post(local)).status).toBe(403);
    expect((await post(publicURL.origin)).status).toBe(200);
  } finally {
    if (old === undefined) delete Bun.env.SNG_SANDBOX_ORIGIN;
    else Bun.env.SNG_SANDBOX_ORIGIN = old;
    await app?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
