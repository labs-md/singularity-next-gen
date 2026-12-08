import type { overview } from "./module";
import { names } from "./setup";

type Desk = ReturnType<typeof overview>;
type Row = Desk["conversations"][number];
export const escape = (v: unknown) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
export const money = (n: number, currency: string) =>
  new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "code" }).format(n / 100);
const localTime = (v: number | string) => new Date(v).toISOString().slice(11, 16) + " UTC";
const words = (s: string) => s.replaceAll("_", " ");
const link = (title: string, view: string, id = "") =>
  '<a href="?view=' + view + "&amp;id=" + encodeURIComponent(id) + '">' + escape(title) + "</a>";
const field = (name: string, value: string) =>
  '<input type="hidden" name="' + name + '" value="' + escape(value) + '">';
const form = (op: string, label: string, fields = "", id = "") =>
  '<form data-op="' + op + '">' + field("id", id) + fields + "<button>" + escape(label) + "</button></form>";
const memo = '<textarea required name="text" placeholder="Write a message" aria-label="Message"></textarea>';
const readable = (v: string, currency: string) =>
  v.replace(/(\d+) minor units/g, (_, n) => money(Number(n), currency));
// The scripted worker reads the rehearsal catalog in integer units. Edit the same data as currency.
export function catalogEditor(body: string, currency: string, saving = false) {
  const split = body.indexOf("{");
  if (split < 0) throw new Error("Include the product catalog in braces.");
  const list = JSON.parse(body.slice(split));
  if (!list || Array.isArray(list) || typeof list !== "object") throw new Error("Expected a product catalog.");
  for (const key of Object.keys(list)) {
    if (saving) {
      const value = String(list[key])
        .replace(new RegExp("^" + currency + "\\s*", "i"), "")
        .replaceAll(",", "");
      if (!/^\d+(\.\d{1,2})?$/.test(value)) throw new Error("Use a currency amount for each product.");
      list[key] = Math.round(Number(value) * 100);
      if (!Number.isSafeInteger(list[key])) throw new Error("Amount is too large.");
    } else list[key] = money(list[key], currency);
  }
  const intro = body.slice(0, split);
  return (
    (saving
      ? intro
          .replace("Quote prices in " + currency, "Quote prices in minor units")
          .replace(/([:,]\\s+)(?=\\d)/g, (_, separator) => separator + currency + " ")
          .replace(
            new RegExp(currency + "\\s*(\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?)", "gi"),
            (_, n) => Math.round(Number(n.replaceAll(",", "")) * 100) + " minor units",
          )
      : readable(intro.replace("Quote prices in minor units", "Quote prices in " + currency), currency)) +
    JSON.stringify(list, null, saving ? 0 : 2)
  );
}
function transcript(row: Row, currency: string) {
  return row.messages
    .map((m) => {
      const inbound = m.direction === "in";
      const text = readable(String(inbound ? (m.customerData as { text: string }).text : m.text), currency);
      let body = escape(text);
      for (const p of row.payments)
        if (p.url)
          body = body.replaceAll(
            escape(p.url),
            '<a target="_blank" rel="noopener" href="' + escape(new URL(p.url).pathname) + '">Open checkout</a>',
          );
      const refs = (m.sources ?? []) as { id: string; version: number }[];
      return (
        '<article class="bubble ' +
        (inbound ? "in" : "out") +
        '"><small>' +
        escape(
          inbound
            ? row.sender
            : m.actorKind === "person"
              ? (names[String(m.actorId)] ?? "Staff")
              : "Contact worker",
        ) +
        " · " +
        localTime(String(m.at)) +
        "</small><p>" +
        body +
        "</p><small>" +
        refs.map((r) => link(r.id + " · v" + r.version, "page", r.id)).join(" ") +
        " " +
        escape(m.delivery) +
        "</small></article>"
      );
    })
    .join("");
}
function card(row: Row, now: number) {
  return (
    '<article class="card"><small>' +
    escape(words(row.state)) +
    " · " +
    escape(names[row.holder ?? ""] ?? (row.state === "with_person" ? "Unclaimed" : "Lantern Rental")) +
    "</small><h3>" +
    link(row.sender ?? row.id, "conversation", row.id) +
    "</h3><p>" +
    escape(words(row.escalations.at(-1) ?? String((row.messages[0].customerData as { text: string }).text))) +
    (row.state === "with_person"
      ? (row.deadline < now ? " · Past deadline " : " · Deadline ") + localTime(row.deadline)
      : "") +
    "</p></article>"
  );
}
export function content(
  view: string,
  id: string,
  desk: Desk,
  who: string,
  extras: {
    held: { id: string; label: string; own: boolean; conversation?: string; customer?: string }[];
    quality: string[];
    page?: { title: string; body: string; version: number };
    pages: { id: string; title: string }[];
  },
) {
  const rows = desk.conversations;
  const row = rows.find((r) => r.id === id);
  const start = form("arrive", "Start a persona now");
  if (view === "conversation" && row)
    return (
      "<h1>" +
      escape(row.sender) +
      "</h1><p>" +
      escape(words(row.state)) +
      "</p>" +
      transcript(row, desk.currency) +
      row.payments
        .map(
          (p) =>
            "<p>Payment request · " +
            money(p.amount, desk.currency) +
            " · " +
            p.status +
            (p.url
              ? ' · <a href="' + escape(new URL(p.url).pathname) + '" target="_blank" rel="noopener">Checkout</a>'
              : "") +
            "</p>",
        )
        .join("") +
      (row.state === "with_person" && !row.holder ? form("take", "Take over", "", id) : "") +
      (row.holder === who
        ? form(
            "reply",
            "Review reply",
            memo +
              (row.payments.some((p) => p.remaining && p.url)
                ? "<small>Include {checkout} to send the open payment link.</small>"
                : ""),
            id,
          ) +
          form(
            "payment",
            "Create payment request",
            '<label>Amount (\x27+escape(desk.currency)+\x27)<input required name="amount" type="number" min="0.01" step="0.01"></label>',
            id,
          ) +
          form("handback", "Hand back", "", id) +
          form("resolve", "Resolve", "", id)
        : "")
    );
  if (view === "all")
    return (
      "<h1>Conversations</h1><nav>" +
      ["All", "Open", "With a person", "Resolved"]
        .map((v, i) => link(v, "all", ["", "open", "with_person", "resolved"][i]))
        .join("") +
      "</nav>" +
      rows
        .filter((r) => !id || r.state === id || (id === "open" && r.state === "waiting"))
        .map((r) => card(r, desk.now))
        .join("")
    );
  if (view === "customer")
    return (
      "<h1>Write as a customer</h1><p>The scripted worker hands off requests outside its playbook, including guest price quotes.</p>" +
      form(
        "write",
        "Send as customer",
        '<label>Invented customer name<input required maxlength="64" name="customer" value="' +
          escape(id) +
          '"></label>' +
          memo,
      ) +
      (id
        ? transcript(
            rows.find((r) => r.sender === "Guest · " + id) ?? { ...rows[0], messages: [], payments: [] },
            desk.currency,
          )
        : "")
    );
  if (view === "page") {
    const p = extras.page;
    return (
      "<h1>Playbook</h1><nav>" +
      extras.pages.map((v) => link(v.title.charAt(0).toUpperCase() + v.title.slice(1), "page", v.id)).join("") +
      "</nav>" +
      (p
        ? "<h2>" +
          escape(p.title) +
          "</h2><p>Version " +
          p.version +
          "</p>" +
          form(
            "revise",
            "Save revision",
            field("version", String(p.version)) +
              field("title", p.title) +
              '<textarea required rows="8" name="body">' +
              escape(id === "quote" ? catalogEditor(p.body, desk.currency) : p.body) +
              "</textarea>",
            id,
          )
        : "")
    );
  }
  if (view === "score") {
    const d = desk.daily;
    return (
      "<h1>Daily scoreboard</h1><p>Today · UTC</p>" +
      Object.entries({
        "Conversations started": d.conversations,
        "Solved without a person": d.solved,
        "Quality holds": d.qualityHolds,
        "Mean first response": d.responses ? (d.firstResponseMs / 1000).toFixed(1) + " s" : "—",
      })
        .map(([k, v]) => '<article class="card"><small>' + k + "</small><h2>" + v + "</h2></article>")
        .join("") +
      "<h2>Handovers by reason</h2>" +
      (Object.keys(d.reasons).length ? entries(d.reasons) : "<p>No handovers today.</p>") +
      "<h2>Persona verdicts</h2>" +
      entries(d.totals) +
      (Object.keys(d.verdicts).length ? entries(d.verdicts) : "<p>No completed persona conversations today.</p>")
    );
  }
  const handovers = rows
    .filter((r) => r.state === "with_person")
    .sort((a, b) => Number(!!a.holder) - Number(!!b.holder) || a.deadline - b.deadline);
  return (
    "<h1>Decision inbox</h1>" +
    start +
    "<h2>Handovers</h2>" +
    (handovers.map((r) => card(r, desk.now)).join("") || "<p>No handovers waiting.</p>") +
    "<h2>Held items</h2>" +
    (extras.held
      .map(
        (h) =>
          "<article><p>" +
          (h.conversation ? link(h.customer ?? "Conversation", "conversation", h.conversation) + " · " : "") +
          escape(h.label.replace(/https:\/\/[^\s]+\/checkout\/[a-f0-9-]+/gi, "Checkout link")) +
          "</p>" +
          (h.own ? form("approve", "Approve and send", "", h.id) + form("discard", "Discard", "", h.id) : "") +
          "</article>",
      )
      .join("") || items([])) +
    "<h2>Quality holds</h2>" +
    items(extras.quality) +
    (who === "owner"
      ? "<details><summary>Sandbox settings</summary>" +
        form(
          "reset",
          "Reset sandbox",
          '<label><input type="checkbox" required> Erase this sandbox and issue new sign-in links</label>',
        ) +
        "</details>"
      : "")
  );
}
function items(values: string[]) {
  return values.length ? values.map((v) => "<p>" + escape(v) + "</p>").join("") : "<p>None waiting.</p>";
}
function entries(values: Record<string, unknown>) {
  return items(Object.entries(values).map(([k, v]) => words(k) + " · " + v));
}

export const style = `*{box-sizing:border-box}body{margin:0;background:#f8f7f1;color:#193b33;font:16px/1.55 system-ui,sans-serif}header,main{max-width:880px;margin:auto;padding:20px clamp(18px,5vw,46px)}header{border-bottom:1px solid #c9d2c6}header b{letter-spacing:.15em}header span{float:right}nav{display:flex;flex-wrap:wrap;gap:8px 20px;margin:12px 0}a{color:#195641;text-underline-offset:4px}h1,h2,h3{font:normal 2rem/1.15 Georgia,serif;margin:20px 0 12px}h1{font-size:clamp(2.4rem,8vw,4rem)}h3{font-size:1.55rem}article,details{padding:17px 22px;margin:12px 0;border:1px solid #c3cfc3;border-radius:12px;background:#fffef8}p{margin:8px 0;white-space:pre-wrap;overflow-wrap:anywhere}small{color:#526559}.bubble{max-width:84%;background:#e3ebdf}.out{margin-left:auto;background:white}button,input,textarea{font:inherit}input,textarea{width:100%;padding:10px;border:1px solid #8a9e91;border-radius:7px;background:white}input[type=checkbox]{width:auto}button{background:#184637;color:white;padding:10px 18px;border:0;border-radius:8px;cursor:pointer}form{margin:15px 0}label,textarea{display:block;margin:8px 0}#error{color:#963b23}details{margin-top:40px}[aria-current=page]{font-weight:bold;text-decoration-thickness:3px}form[data-op=resolve] button,#signout{background:#e5ebe5;color:#193b33}form[data-op=reset] button{background:#823e35}`;
export const shell =
  '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lantern Rental · LABS</title><style>' +
  style +
  '</style><header><b>LABS</b> / Lantern Rental <span><b id="who"></b> <button id="signout" hidden>Sign out</button></span><nav>' +
  [
    ["Inbox", "inbox"],
    ["Conversations", "all"],
    ["Customer chat", "customer"],
    ["Playbook", "page"],
    ["Scoreboard", "score"],
  ]
    .map(([a, b]) => link(a, b))
    .join("") +
  '</nav></header><main><p role="alert" id="error"></p><section id="content"></section></main><script src="/app.js"></script></html>';
