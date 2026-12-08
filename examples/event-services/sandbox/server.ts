import { readFileSync, rmSync } from "node:fs";
import { createPrivateKey } from "node:crypto";
import { join } from "node:path";
import { signingDevice } from "../../../packages/sim/keys";
import type { Command } from "@singularity/kernel";
type Held = { command: Command<{ text?: string }>; spaceId: string; display?: { text: string } };
import { isObject } from "@singularity/kernel";
import type { Caller } from "../../../packages/interface";
import { assessments, conversationTask, type ConversationRow } from "../../../packages/server/contact-turn";
import { openDesk } from "./desk";
import { generation, initialize, names } from "./setup";
import { catalogEditor, content, money, shell, style } from "./view";
import type { overview } from "./module";
type Snapshot = ReturnType<typeof overview>;
export async function serve(
  dir: string,
  port: number,
  options: { now?: () => Date; pace?: number; automatic?: boolean } = {},
) {
  let desk = await openDesk(dir, options.now, options.pace);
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
      const snapshot = await read<Snapshot>(who, "sandbox.overview");
      const pages = await read<{ id: string }[]>(who, "page.browse", { parent: "playbook" });
      const page =
        data.view === "page" && id
          ? await read<{ history: { title: string; body: string; version: number }[] }>(who, "page.read", { id })
          : null;
      const held = await read<Held[]>(who, "gate.held");
      const report = await read<{ quality: { seat: string; held: boolean }[] }>(who, "contact.report");
      return {
        name: names[who.actor.id],
        html: content(data.view, id, snapshot, who.actor.id, {
          page: page?.history.at(-1),
          held: held.map((h) => ({
            id: h.command.id,
            label: h.display?.text ?? h.command.input.text ?? h.command.type,
            own: h.command.actor.id === who.actor.id,
          })),
          quality: report.quality.filter((q) => q.held).map((q) => q.seat),
          pages: ["playbook", ...pages.map((p) => p.id)],
        }),
      };
    }
    if (data.op === "reset") {
      await cmd("sandbox.reset", {});
      const old = generation(dir);
      const tokens = await initialize(dir, true, options.now?.());
      const next = await openDesk(dir, options.now, options.pace);
      await desk.close();
      desk = next;
      rmSync(old, { recursive: true, force: true });
      return { token: tokens.owner };
    }
    if (data.op === "approve") {
      const held = (await read<Held[]>(who, "gate.held")).find(
        (h) => h.command.id === id && h.command.actor.id === who.actor.id,
      );
      if (!held) throw new Error("This item is unavailable.");
      const key = createPrivateKey(readFileSync(join(generation(dir), who.actor.id + ".pem")));
      await cmd("gate.approve", signingDevice(key, who.actor.id, "staff-app").proof(held.spaceId, held.command));
    } else if (data.op === "arrive") await cmd("sandbox.arrive", {});
    else if (data.op === "write") await cmd("sandbox.write", { customer: data.customer, text: data.text });
    else if (data.op === "revise") {
      const page = await read<{ history: { version: number }[] }>(who, "page.read", { id });
      if (page.history.at(-1)?.version !== Number(data.version))
        throw new Error("Page changed. Reload before saving.");
      await cmd(
        "page.revise",
        { id, title: data.title, body: id === "quote" ? catalogEditor(data.body, true) : data.body },
        {
          expects: { ["page:" + id]: desk.kernel.space.streamVersion("page:" + id) },
        },
      );
    } else {
      const row = await read<
        ConversationRow & { task: string; message: string; asked: boolean; customer: string; holder?: string }
      >(who, "contact.conversation", { id });
      if (!row) throw new Error("Unknown conversation.");
      if (data.op === "take") {
        const assignment = crypto.randomUUID();
        await cmd("assignment.propose", { id: assignment, task: row.task, assignee: who.actor.id });
        await cmd("assignment.confirm", { id: assignment });
        await cmd("contact.takeover", { id, assignment });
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
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      },
    });
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    maxRequestBodySize: 65536,
    async fetch(req) {
      const url = new URL(req.url);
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
              const origin = req.headers.get("origin");
              if (origin !== url.origin && origin !== "https://" + url.host)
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
              '<meta name="viewport" content="width=device-width"><title>Sandbox checkout</title><style>' +
                style +
                "</style><main><small>LABS / Sandbox checkout</small><h1>" +
                money(row.amount) +
                "</h1><p>" +
                message +
                "</p>" +
                (desk.checkout(url.pathname)?.remaining
                  ? '<form method="post"><button name="result" value="succeeded">Pay</button> <button name="result" value="failed">Decline</button></form>'
                  : "") +
                "</main>",
            );
          });
        }
        if (url.pathname !== "/desk" || req.method !== "POST") return new Response(null, { status: 404 });
        const data = await req.json();
        return await serial(async () => {
          const auth = req.headers.get("authorization") ?? "";
          const who = auth.startsWith("Bearer ") && desk.kernel.authenticate(auth.slice(7));
          if (!who || who.actor.kind !== "person")
            return Response.json({ error: "Open your personal sign-in link." }, { status: 401 });
          return Response.json(await action(who, data), { headers: { "Cache-Control": "no-store" } });
        });
      } catch (e) {
        return Response.json({ error: e instanceof Error ? e.message : "Request failed" }, { status: 400 });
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
