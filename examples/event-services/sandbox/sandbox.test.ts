import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialize } from "./setup";
import { serve } from "./server";
import { rehearse } from "../rehearsal";
import { personas } from "../personas";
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
    for (let i = 0; i < 2; i++) {
      await call("arrive");
      for (let j = 0; j < 4; j++) await advance();
    }
    const score = await call("view", { view: "score" });
    for (const index of [0, 37, 74]) {
      const p = personas[index];
      const simulation = await rehearse(p);
      const verdict = verdicts.find((v) => simulation.counts[v]);
      expect(score.html).toContain(p.id + "/1 · " + verdict);
    }
    const inbox = await call("view", { view: "inbox" });
    const id = inbox.html.match(/view=conversation&amp;id=([a-f0-9]+)/)?.[1];
    expect(id).toBeTruthy();
    await call("take", { id });
    const view = () => call("view", { view: "conversation", id });
    expect((await view()).html).toContain("Review reply");
    await call("payment", { id, amount: "12.50" });
    await call("reply", { id, text: "You can pay here: {checkout}" });
    const held = (await call("view", { view: "inbox" })).html.match(
      /data-op="approve"><input type="hidden" name="id" value="([^"]+)"/,
    );
    await call("approve", { id: held[1] });
    await advance();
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
    expect(await pay("failed")).toContain("Payment declined");
    expect(await pay("succeeded")).toContain("Payment complete");
    expect(await pay("succeeded")).toContain("Payment complete");
    expect((await view()).html).toContain("Paid");
    await expect(call("reset")).rejects.toThrow();
    await call("resolve", { id });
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
    const { token } = await call("reset", {}, tokens.owner);
    await expect(call("view")).rejects.toThrow("sign-in");
    expect((await call("view", {}, token)).html).toContain("No handovers waiting");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
