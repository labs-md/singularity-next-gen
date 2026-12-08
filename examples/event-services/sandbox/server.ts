import { readFileSync, rmSync } from "node:fs";
import { createPrivateKey } from "node:crypto";
import { join } from "node:path";
import { signingDevice } from "../../../packages/sim/keys";
import type { Command } from "@singularity/kernel";
type Held = { command: Command<{ id?: string; text?: string }>; spaceId: string; display?: { text: string } };
import { isObject } from "@singularity/kernel";
import type { Caller } from "../../../packages/interface";
import { assessments, conversationTask, type ConversationRow } from "../../../packages/server/contact-turn";
import { openDesk } from "./desk";
import { generation, prepare, names } from "./setup";
import { publicOrigin } from "./origin";
class StaffNotice extends Error {}
import { catalogEditor, content, money, shell, style } from "./view";
import type { overview } from "./module";
type Snapshot = ReturnType<typeof overview>;
export async function serve(
  dir: string,
  port: number,
  options: { now?: () => Date; pace?: number; automatic?: boolean } = {},
) {
  const origin = publicOrigin();
  const open = (folder: string) => openDesk(dir, options.now, options.pace, folder, origin);
  let desk = await open(generation(dir));
  // Reset, connector turns and multi-command staff actions share a queue. Authenticate inside it.
  let tail = Promise.resolve();
  function serial<T>(fn: () => Promise<T>) {
    const run = tail.then(fn);
    tail = run.then(
      () => {},
      () => {},
    );
    return run;
  }
  async function read<T>(who: Caller, op: string, input = {}) {
    const result = await desk.api.call(op, input, who);
    if (!isObject(result) || !("value" in result)) throw new Error("Cannot read " + op);
    return result.value as T;
  }
  async function action(who: Caller, data: Record<string, string>) {
    const id = data.id || "";
    const cmd = (op: string, input: object, opts = {}) => desk.command(who, op, input, opts);
    if (data.op === "view") {
      const view = data.view || "inbox";
      const snapshot = await read<Snapshot>(who, "sandbox.overview", { view, id });
      const pages =
        view === "page"
          ? await read<{ id: string; title: string }[]>(who, "page.browse", { parent: "playbook" })
          : [];
      const page =
        data.view === "page" && id
          ? await read<{ history: { title: string; body: string; version: number }[] }>(who, "page.read", { id })
          : null;
      const held = view === "inbox" ? await read<Held[]>(who, "sandbox.held") : [];
      const customers = new Map(snapshot.conversations.map((r) => [r.id, r.sender]));
      for (const h of held) {
        const id = h.command.input.id;
        if (h.command.type === "contact.reply" && id && !customers.has(id)) {
          const row = await read<{ sender?: string } | null>(who, "contact.conversation", { id });
          customers.set(id, row?.sender);
        }
      }
      return {
        name: names[who.actor.id],
        html: content(data.view, id, snapshot, who.actor.id, {
          page: page?.history.at(-1),
          held: held.map((h) => ({
            id: h.command.id,
            label: h.display?.text ?? h.command.input.text ?? h.command.type,
            conversation: h.command.type === "contact.reply" ? h.command.input.id : undefined,
            customer: customers.get(h.command.input.id ?? ""),
            own: h.command.actor.id === who.actor.id,
          })),
          quality: snapshot.quality,
          pages: [{ id: "playbook", title: "Lantern Rental playbook" }, ...pages],
        }),
      };
    }
    if (data.op === "reset") {
      await cmd("sandbox.reset", {});
      const old = generation(dir);
      const ready = await prepare(dir, true, options.now?.());
      let next;
      try {
        next = await open(ready.folder);
        ready.activate();
      } catch (error) {
        await next?.close();
        rmSync(ready.folder, { recursive: true, force: true });
        throw error;
      }
      const previous = desk;
      desk = next;
      await previous.close();
      rmSync(old, { recursive: true, force: true });
      return { token: ready.tokens.owner };
    }
    if (data.op === "discard") {
      await cmd("gate.discard", { held: id });
      return { ok: true };
    }
    if (data.op === "approve") {
      const held = (await read<Held[]>(who, "sandbox.held")).find(
        (h) => h.command.id === id && h.command.actor.id === who.actor.id,
      );
      if (!held) throw new StaffNotice("This item is unavailable.");
      const key = createPrivateKey(readFileSync(join(generation(dir), who.actor.id + ".pem")));
      await cmd("gate.approve", signingDevice(key, who.actor.id, "staff-app").proof(held.spaceId, held.command));
    } else if (data.op === "arrive") await cmd("sandbox.arrive", {});
    else if (data.op === "write") await cmd("sandbox.write", { customer: data.customer, text: data.text });
    else if (data.op === "revise") {
      const page = await read<{ history: { version: number; body: string }[] }>(who, "page.read", { id });
      if (page.history.at(-1)?.version !== Number(data.version))
        throw new StaffNotice("Page changed. Reload before saving.");
      const original = page.history.at(-1)!.body;
      let body = data.body;
      if (id === "quote") {
        try {
          body =
            data.body === catalogEditor(original, desk.currency)
              ? original
              : catalogEditor(data.body, desk.currency, true);
        } catch {
          throw new StaffNotice("Enter a valid catalog with a currency amount for each product.");
        }
      }
      await cmd(
        "page.revise",
        { id, title: data.title, body },
        {
          expects: { ["page:" + id]: desk.kernel.space.streamVersion("page:" + id) },
        },
      );
    } else {
      const row = await read<
        ConversationRow & {
          state: string;
          task: string;
          message: string;
          asked: boolean;
          customer: string;
          holder?: string;
        }
      >(who, "contact.conversation", { id });
      if (!row) throw new Error("Unknown conversation.");
      if (data.op === "take") {
        if (row.state !== "with_person" || row.holder || !row.task)
          throw new StaffNotice("This handover is no longer available. Refresh the inbox.");
        const assignment = crypto.randomUUID();
        await desk.kernel.space.writeWhenFree(() => {
          // All three decisions recheck the caller's authority under this write lock.
          // Throwing rolls back the events and command receipts from earlier decisions.
          function take(type: string, input: object) {
            const result = desk.kernel.intake(
              { ...who, type, input, id: crypto.randomUUID(), intent: { id: "reply" }, expects: {} },
              { wait: false },
            );
            if (result instanceof Promise || result.status !== "accepted")
              throw new Error("Takeover refused at " + type + ": " + JSON.stringify(result));
          }
          take("assignment.propose", { id: assignment, task: row.task, assignee: who.actor.id });
          take("assignment.confirm", { id: assignment });
          take("contact.takeover", { id, assignment });
        });
      } else if (data.op === "reply") {
        const messages = conversationTask(
          { type: "contact.reply", seat: "help-desk", intent: "reply", caseId: id },
          row,
        ).input.messages;
        const turn = messages.some((m) => m.direction === "in" && m.asked === undefined)
          ? assessments(messages)
          : { message: row.message, asked: row.asked };
        const result = await cmd("contact.reply", { id, ...turn, kind: "question", text: data.text });
        if (result.status === "held") return { held: true };
      } else if (data.op === "payment") {
        if (who.actor.id !== row.holder || !/^\d+(\.\d{1,2})?$/.test(data.amount))
          throw new Error("Take over and enter an amount.");
        const amount = Math.round(Number(data.amount) * 100);
        if (!Number.isSafeInteger(amount) || amount < 1) throw new Error("Enter a positive amount.");
        const request = crypto.randomUUID();
        await cmd("payment.request", {
          id: request,
          party: row.customer,
          amount,
          receivable: "rental-due",
          reference: id,
        });

        await desk.payment.link(request);
      } else if (data.op === "handback" || data.op === "resolve") await cmd("contact." + data.op, { id });
      else throw new Error("Unknown action.");
    }
    return { ok: true };
  }
  const html = (body: string) =>
    new Response(body, {
      headers: {
        "Content-Type": "text/html;charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "same-origin",
        "Content-Security-Policy":
          "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      },
    });
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    maxRequestBodySize: 65536,
    async fetch(req, listener) {
      const url = new URL(req.url);
      const allowed = origin
        ? [origin]
        : ["http://localhost:" + listener.port, "http://127.0.0.1:" + listener.port];
      const target = allowed.find((address) => new URL(address).host === req.headers.get("host"));
      if (!target) return new Response("Unknown host", { status: 403 });
      try {
        if (url.pathname === "/" && req.method === "GET") return html(shell);
        if (url.pathname === "/app.js" && req.method === "GET")
          return new Response(Bun.file(import.meta.dir + "/app.js"));
        if (url.pathname.startsWith("/checkout/")) {
          return await serial(async () => {
            const row = desk.checkout(url.pathname);
            if (!row) return new Response("Unknown checkout", { status: 404 });
            let message = row.remaining ? "Payment requested" : "Payment complete";
            if (req.method === "POST") {
              const source = req.headers.get("origin");
              if (
                source !== target &&
                !(!origin && (!source || source === "null") && req.headers.get("sec-fetch-site") === "same-origin")
              )
                return new Response("Origin refused", { status: 403 });
              const result = (await req.formData()).get("result");
              if (result !== "failed" && result !== "succeeded")
                return new Response("Invalid result", { status: 400 });
              await desk.pay(url.pathname, result);
              message =
                result === "failed"
                  ? "Payment declined"
                  : desk.checkout(url.pathname)?.remaining
                    ? "Payment under review"
                    : "Payment complete";
            }
            return html(
              '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sandbox checkout</title><style>' +
                style +
                "</style><main><small>LABS / Sandbox checkout</small><h1>" +
                money(row.amount, desk.currency) +
                "</h1><p>" +
                message +
                "</p>" +
                (desk.checkout(url.pathname)?.remaining
                  ? '<form method="post"><button name="result" value="succeeded">Pay</button> <button name="result" value="failed">Decline</button></form>'
                  : "") +
                '<p><a href="/?view=customer">Back to customer chat</a></p></main></html>',
            );
          });
        }
        if (url.pathname !== "/desk" || req.method !== "POST") return new Response(null, { status: 404 });
        const data = await req.json();
        const respond = async () => {
          const auth = req.headers.get("authorization") ?? "";
          const sessionDesk = desk;
          const who = auth.startsWith("Bearer ") && desk.kernel.authenticate(auth.slice(7));
          if (!who || who.actor.kind !== "person")
            return Response.json({ error: "Open your personal sign-in link." }, { status: 401 });
          if (!isObject(data) || typeof data.op !== "string")
            throw new StaffNotice("Choose an action and try again.");
          if (Object.values(data).some((v) => v !== null && typeof v !== "string"))
            throw new StaffNotice("Check the form and try again.");
          const result = await action(who, data as Record<string, string>);
          if (data.op === "view" && (desk !== sessionDesk || !desk.kernel.authenticate(auth.slice(7))))
            return Response.json({ error: "Signed out. Open your new sign-in link." }, { status: 401 });
          return Response.json(result, { headers: { "Cache-Control": "no-store" } });
        };
        return await (data?.op === "view" ? respond() : serial(respond));
      } catch (e) {
        console.warn("Sandbox request failed", e);
        return Response.json(
          {
            error:
              e instanceof StaffNotice
                ? e.message
                : "This action could not be completed. Refresh the page and try again.",
          },
          { status: 400 },
        );
      }
    },
  });

  let pending = false;
  const tick = () => serial(() => desk.tick());
  const timer =
    options.automatic === false
      ? undefined
      : setInterval(() => {
          if (!pending) {
            pending = true;
            void tick()
              .catch(console.error)
              .finally(() => {
                pending = false;
              });
          }
        }, 500);
  return {
    server,
    tick,
    async close() {
      clearInterval(timer);
      await server.stop(true);
      await tail;
      await desk.close();
    },
  };
}
