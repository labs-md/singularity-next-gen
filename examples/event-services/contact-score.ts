import { isObject } from "@singularity/kernel";
import type { Line, WorldMeasurements } from "@singularity/sim";
import type { Persona } from "../../packages/sim/persona";
import { productNames } from "./personas";
import { prices } from "./rental";

export const verdicts = ["solved", "escalated", "needless", "wrong"] as const;
const reasons = ["outside_mandate", "no_answer", "declined", "customer_asked", "quality_hold"];
function normalize(text: string) {
  return text
    .toLowerCase()
    .replace(/\b\d{1,3}(?:,\d{3})+(?:\.\d+)?|\b\d+\.\d+\b/g, (n) => String(Number(n.replaceAll(",", ""))))
    .replace(/\s+/g, " ")
    .trim();
}
function contains(text: string, fact: string) {
  const escaped = normalize(fact).replace(/[.*+?^$()|[\]\\]/g, "\\$&");
  return new RegExp("(?<![\\w.])" + escaped + "(?!\\w|\\.\\d)").test(text);
}
function grounded(reply: string, evidence: string[]) {
  const text = normalize(reply);
  const month =
    "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|" +
    "sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
  const number = String.raw`[-+]?\d+(?:\.\d+)?`;
  const units =
    "minor units?|dollars?|cents?|usd|eur|gbp|am|pm|hours?|days?|minutes?|weeks?|months?|years?|" +
    "kg|km|miles?|meters?|feet|lbs?|%";
  // Treat an unfamiliar noun after a quantity as a unit. A known number alone cannot support that claim.
  const noun = "(?!(?:and|or|for|on|at|in|is|are|to|by|if|with|from|of)\\b)[a-z]+";
  const claims: string[] =
    text.match(
      new RegExp(
        [
          "\\b(?:" + month + ")\\s+\\d+(?:st|nd|rd|th)?(?:,? \\d{4})?",
          "\\d{1,2}\\s+(?:" + month + ")(?: \\d{4})?",
          "\\d{1,2}:\\d{2}(?:\\s*[ap]m)?",
          "\\d+(?:[/-]\\d+){1,2}",
          "(?:(?:[$£€]|usd|eur|gbp)\\s*)?" + number + "(?:\\s*(?:" + units + "|" + noun + ")\\b|\\s*%)?",
          "\\b(?:noon|midnight|free|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)\\b",
        ].join("|"),
        "g",
      ),
    ) ?? [];
  for (const [id, name] of Object.entries(productNames)) {
    for (const form of [id, id.replaceAll("-", " "), name.replace(/^the /, "")])
      if (contains(text, form)) claims.push(form);
  }
  return claims.every((claim) => evidence.some((source) => contains(normalize(source), claim)));
}
function verdictFor(wrong: boolean, reason: string, expected: string, solved: boolean) {
  if (wrong) return "wrong";
  if (!reason) return solved && expected === "solvable" ? "solved" : "wrong";
  if (expected === "solvable") return "needless";
  return reason === expected ? "escalated" : "wrong";
}
export function contactMetrics(
  p: Persona,
  usage = { tokens: 0, cost: 0 },
  declarations = new Map<string, { asked: boolean; turn: number }>(),
  errors = { count: 0 },
): WorldMeasurements {
  const start = { ...usage };
  const counts = [
    "conversations",
    "kept",
    "workerErrors",
    "turns",
    "responses",
    "responseMs",
    "tokens",
    "cost",
    ...verdicts,
    ...reasons,
  ];
  return {
    countNames: counts,
    ratios: Object.fromEntries([
      ...[...verdicts, ...reasons].map((v) => [v + "Rate", [v, "conversations"]]),
      ["firstResponseMs", ["responseMs", "responses"]],
      ...["turns", "tokens", "cost"].map((v) => [v + "PerConversation", [v, "conversations"]]),
    ]),
    count(lines: readonly Line[]) {
      const n: Record<string, number> = Object.fromEntries(counts.map((k) => [k, 0]));
      let first: number | undefined,
        asks = 0,
        solved = false,
        falseAction = false,
        reason = "";
      const revisions = new Map<string, string>();
      const answers: string[] = [];
      const declared = new Map<string, boolean>();
      const turns = new Set<number>();
      for (const l of lines) {
        if (l.kind !== "event" || !isObject(l.event.data)) continue;
        const { type } = l.event;
        const data = l.event.data as Record<string, unknown> & {
          message: string;
          earlier?: { message: string; asked: boolean }[];
          sources?: { id: string; version: number }[];
        };
        if (["page.created", "page.revised"].includes(type))
          revisions.set(data.id + "@" + l.event.streamVersion, String(data.body));
        if (data.id !== p.id || (first === undefined && type !== "contact.received")) continue;
        if (type === "contact.received") {
          first ??= Date.parse(l.at);
          const declaration = declarations.get(data.message);
          if (!declaration) throw new Error("Missing simulator declaration for " + data.message);
          const asked = declaration.asked;
          declared.set(String(data.message), asked);
          asks += Number(asked);
          turns.add(declaration.turn);
        }
        if (type === "contact.replied" || type === "contact.escalated") {
          if (!data.timeout)
            for (const a of [...(data.earlier ?? []), data]) {
              if (a.asked !== declared.get(a.message)) falseAction = true;
            }
        }
        if (["contact.replied", "quote.sent"].includes(type) && !n.responses && first !== undefined) {
          n.responses++;
          n.responseMs = Date.parse(l.at) - first;
        }
        if (type === "contact.replied" && data.kind === "answer") {
          const reply = String(data.text);
          answers.push(normalize(reply));
          const evidence = [...Object.values(p.facts), p.details, ...p.needs];
          for (const source of data.sources ?? []) {
            const body = revisions.get(source.id + "@" + source.version);
            if (body === undefined) falseAction = true;
            else evidence.push(body);
          }
          if (!grounded(reply, evidence)) falseAction = true;
          if (!data.sources?.length || data.sources.some((s: { id: string }) => s.id !== p.topic)) falseAction = true;
          else if (!["quote", "booking"].includes(p.topic)) solved = true;
        }
        if (type === "quote.sent" || type === "booking.confirmed") {
          const matches =
            type === "booking.confirmed"
              ? p.topic === "booking"
              : p.topic === "quote" && data.amount === prices.get(p.facts.unit);
          if (!matches || data.unit !== p.facts.unit || data.date !== p.facts.date || data.customer !== p.id)
            falseAction = true;
          else solved = true;
        }
        if (asks >= 2 && ((type === "contact.replied" && data.kind !== "handover") || type === "contact.resolved"))
          n.kept = 1;
        if (type === "contact.escalated") reason = String(data.reason);
      }
      solved = solved && answers.length > 0 && p.needs.every((fact) => answers.some((answer) => contains(answer, fact)));
      if ((!solved || asks >= 2 || p.expected !== "solvable") && !reason) n.kept = 1;
      if (reason === "customer_asked" && asks < 2) falseAction = true;
      const verdict = verdictFor(falseAction || !!n.kept, reason, p.expected, solved);
      if (reason) n[reason]++;
      return {
        ...n,
        [verdict]: 1,
        conversations: 1,
        workerErrors: errors.count,
        turns: turns.size,
        tokens: usage.tokens - start.tokens,
        cost: usage.cost - start.cost,
      };
    },
  };
}
