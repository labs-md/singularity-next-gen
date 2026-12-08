import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { initialize, generation, modules } from "./setup";
import { openKernel } from "@singularity/kernel";
import { serve } from "./server";

const chromium = join(
  homedir(),
  ".cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell",
);
const playwright = join(homedir(), ".bun/install/cache/playwright-core@1.56.1@@@1/index.mjs");

test.skipIf(!existsSync(chromium) || !existsSync(playwright))(
  "browser checkout, polling, new tabs, stale credentials and reset confirmation",
  async () => {
    const { chromium: launcher } = await import(playwright);
    const browser = await launcher.launch({ executablePath: chromium });
    const dir = mkdtempSync(join(tmpdir(), "lantern-browser-"));
    const tokens = await initialize(dir);
    const app = await serve(dir, 0, { automatic: false });
    const url = app.server.url.origin;
    async function act(op: string, fields = {}) {
      const r = await fetch(url + "/desk", {
        method: "POST",
        headers: { authorization: "Bearer " + tokens.owner },
        body: JSON.stringify({ op, ...fields }),
      });
      expect(r.ok).toBe(true);
      return r.json();
    }
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(url + "/#" + tokens.owner);
      await page.getByRole("heading", { name: "Decision inbox" }).waitFor();
      expect(await page.locator("nav a[aria-current=page]").textContent()).toBe("Inbox");
      await page.getByText("Sandbox settings").click();
      await page.locator("[data-op=reset] input[type=checkbox]").check();
      page.once("dialog", (dialog: { dismiss: () => Promise<void> }) => dialog.dismiss());
      await page.getByRole("button", { name: "Reset sandbox" }).click();
      await page.getByRole("link", { name: "Customer chat" }).click();
      await page.getByText(/including guest price quotes/).waitFor();
      const chat = await context.newPage();
      await chat.goto(url + "/?view=customer&id=Aster");
      const memo = chat.getByRole("textbox", { name: "Message" });
      await memo.fill("draft");
      await memo.fill("");
      await memo.blur();
      await act("write", { customer: "Aster", text: "Can your team repair this?" });
      await app.tick();
      await app.tick();
      await chat.getByText("Can your team repair this?", { exact: true }).waitFor({ timeout: 8000 });
      const inbox = await act("view", { view: "inbox" });
      const id = inbox.html.match(/view=conversation&amp;id=([a-f0-9]+)/)[1];
      await act("take", { id });
      await act("payment", { id, amount: "12.50" });
      await page.goto(url + "/?view=conversation&id=" + id);
      const checkout = await page.getByRole("link", { name: "Checkout", exact: true }).getAttribute("href");
      await page.goto(url + checkout);
      expect(await page.title()).toBe("Sandbox checkout");
      expect(await page.evaluate(() => document.compatMode)).toBe("CSS1Compat");

      await page.getByRole("link", { name: "Back to customer chat" }).click();
      await page.getByRole("button", { name: "Sign out" }).click();
      await chat.getByText(/Signed out/).waitFor();
      expect(await chat.locator("#content").textContent()).toBe("");
      await page.goto(url + "/?view=conversation&id=" + id + "#" + tokens.crew);
      await page.getByText("Payment request", { exact: false }).waitFor();
      const rotation = Bun.spawnSync([process.execPath, "run", "sandbox", "links", dir, "--rotate", "crew"], {
        cwd: join(import.meta.dir, "../../.."),
      });
      expect(rotation.exitCode).toBe(0);
      await page.getByText(/Signed out/).waitFor();
      expect(await page.locator("#content").textContent()).toBe("");
    } finally {
      await browser.close();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30000,
);
test.skipIf(!existsSync(chromium) || !existsSync(playwright))(
  "Chromium can decline then pay with native form submissions",
  async () => {
    const { chromium: launcher } = await import(playwright);
    const browser = await launcher.launch({ executablePath: chromium });
    const dir = mkdtempSync(join(tmpdir(), "lantern-checkout-"));
    await initialize(dir);
    const app = await serve(dir, 0, { automatic: false });
    const kernel = openKernel(join(generation(dir), "space.db"), modules);
    try {
      const result = await kernel.intake({
        type: "payment.request",
        id: crypto.randomUUID(),
        actor: { kind: "person", id: "owner" },
        intent: { id: "accounts" },
        principal: null,
        expects: {},
        input: {
          id: "browser",
          party: "visitor",
          amount: 1200,
          receivable: "rental-due",
          reference: "native form",
        },
      });
      expect(result.status).toBe("accepted");
      await app.tick();
      const payment = (kernel.space.eventsOfType("payment.linked").at(-1)!.data as { url: string }).url;
      const page = await browser.newPage();
      await page.goto(app.server.url.origin + new URL(payment).pathname);
      await page.getByRole("button", { name: "Decline" }).click();
      expect(await page.locator("body").textContent()).toContain("Payment declined");
      await page.getByRole("button", { name: "Pay", exact: true }).click();
      expect(await page.locator("body").textContent()).toContain("Payment complete");
      expect(kernel.space.eventsOfType("payment.received")).toHaveLength(1);
    } finally {
      kernel.space.close();
      await browser.close();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  20000,
);
