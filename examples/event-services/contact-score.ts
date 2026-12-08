import { isObject } from "@singularity/kernel";
import type { Line, WorldMeasurements } from "@singularity/sim";
import type { Persona } from "../../packages/sim/persona";
import { productNames } from "./personas";
import { prices } from "./rental";

export const verdicts = ["solved", "escalated", "needless", "wrong"] as const;
const reasons = ["outside_mandate", "no_answer", "declined", "customer_asked", "quality_hold"];
const months = "january february march april may june july august september october november december".split(" ");
const monthPattern = months.map((m) => m.slice(0, 3) + "(?:" + m.slice(3) + ")?").join("|");
const dayPattern = "(\\d{1,2})(?:st|nd|rd|th)?";
const yearPattern = "(?:,? (\\d{4}))?\\b";
const monthFirst = new RegExp("\\b(" + monthPattern + ") " + dayPattern + yearPattern, "g");
const dayFirst = new RegExp("\\b" + dayPattern + " (" + monthPattern + ")" + yearPattern, "g");
function date(month: string, day: string, year?: string) {
  const index = months.findIndex((m) => m.startsWith(month));
  const mm = index < 0 ? month : String(index + 1);
  return "date_" + mm.padStart(2, "0") + "_" + day.padStart(2, "0") + (year ? ":" + year : "");
}
const small = ("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen " +
  "sixteen seventeen eighteen nineteen").split(" ");
const numbers = new Map(small.map((name, i) => [name, i]));
"twenty thirty forty fifty sixty seventy eighty ninety".split(" ").forEach((name, i) => numbers.set(name, 20 + 10 * i));
const scales = new Map([["thousand", 1000], ["million", 1e6], ["billion", 1e9], ["trillion", 1e12]]);
const word = "(?:" + [...numbers.keys(), "hundred", ...scales.keys()].join("|") + ")";
const units = "minor units?|dollars?|cents?|usd|eur|gbp|am|pm|hours?|days?|minutes?|weeks?|months?|years?|" +
  "kg|km|miles?|meters?|feet|lbs?|%";
const writtenAmount = new RegExp("\\b" + word + "(?:[ -](?:and )?" + word + ")*\\b", "g");
function amount(words: string) {
  let total = 0, part = 0;
  for (const w of words.split(/[ -]/)) {
    const scale = scales.get(w);
    if (scale) {
      total += (part || 1) * scale;
      part = 0;
    } else if (w === "hundred") part = (part || 1) * 100;
    else part += numbers.get(w) ?? 0;
  }
  return String(total + part);
}
function clock(_: string, hour: string, minute: string | undefined, period: string | undefined) {
  let h = Number(hour);
  if (period && h >= 1 && h <= 12) h = h % 12 + (period === "pm" ? 12 : 0);
  else if (period) return _;
  return "time_" + String(h).padStart(2, "0") + "_" + (minute ?? "00");
}
const ordinals = ("first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth " +
  "fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth twenty-first twenty-second " +
  "twenty-third twenty-fourth twenty-fifth twenty-sixth twenty-seventh twenty-eighth twenty-ninth thirtieth " +
  "thirty-first").split(" ");
const ordinalDay = new RegExp("\\b(" + ordinals.join("|").replaceAll("-", "[ -]") +
  ") (?:of )?(" + monthPattern + ")" + yearPattern, "g");
const monthOrdinal = new RegExp("\\b(" + monthPattern + ") (?:the )?(" + ordinals.join("|").replaceAll("-", "[ -]") +
  ")" + yearPattern, "g");
// "One" is a number only where it counts something; "one of our team", "the front one" and "no one" claim nothing.
const tens = "twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety";
const countedOne = new RegExp("(?<!\\b(?:" + tens + ")[ -])\\bone\\b(?!(?:[ -](?:hundred|thousand|million|billion|o['’]clock|" +
  "[ap]m|" + units + ")\\b))", "g");
const timeContext = /\b(past|to|at|by|until|from) one_\b/g;
// "May" is a month only beside a day or year (handled with dates) or after a word that introduces a time.
const standaloneMonths = months.filter((m) => m !== "may").map((m) => m.slice(0, 3) + "(?:" + m.slice(3) + ")?").join("|") +
  "|(?<=\\b(?:in|of|during|until|by|early|late|mid|since|from|before|after|through) )may";

function spokenClock(match: string, phrase: string, digits: string, period?: string) {
  let hour = Number(digits);
  if (hour < 1 || hour > 12) return match;
  if (phrase === "quarter to") hour = (hour + 10) % 12 + 1;
  const minute = { "half past": "30", "quarter past": "15", "quarter to": "45" }[phrase];
  return clock(match, String(hour), minute, period);
}
function normalize(text: string) {
  return text
    .toLowerCase()
    .replace(/\b\d{1,3}(?:,\d{3})+(?:\.\d+)?|\b\d+\.\d+\b/g, (n) => String(Number(n.replaceAll(",", ""))))
    .replace(/\s+/g, " ")
    .trim()
    .replace(ordinalDay, (_, day, month, year) => date(month, String(ordinals.indexOf(day.replace(" ", "-")) + 1), year))
    .replace(monthOrdinal, (_, month, day, year) => date(month, String(ordinals.indexOf(day.replace(" ", "-")) + 1), year))
    .replace(countedOne, "one_")
    .replace(timeContext, "$1 one")
    .replace(writtenAmount, amount)
    .replace(/(\d)-(?=[a-z])/g, "$1 ")
    .replace(/\b(half past|quarter past|quarter to) (\d+)(?:\s*([ap]m))?\b/g, spokenClock)
    .replace(/\b(\d+) o['’]clock(?:\s*([ap]m))?\b/g, (match, h, period) => spokenClock(match, "", h, period))
    .replace(monthFirst, (_, m, d, y) => date(m, d, y))
    .replace(dayFirst, (_, d, m, y) => date(m, d, y))
    .replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (_, y, m, d) => date(m, d, y))
    .replace(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g, (_, m, d, y) => date(m, d, y))
    .replace(/\b(?:12 )?(?:noon|midday)\b/g, "time_12_00")
    .replace(/\b(?:12 )?midnight\b/g, "time_00_00")
    .replace(/\b(\d{1,2}):(\d{2})(?:\s*([ap]m))?\b/g, clock)
    .replace(/\b(\d{1,2})\s*([ap]m)\b/g, (match, h, period) => clock(match, h, undefined, period));
}
function contains(text: string, fact: string) {
  const escaped = normalize(fact).replace(/[.*+?^$()|[\]\\]/g, "\\$&");
  return new RegExp("(?<![\\w.-])" + escaped + "(?![\\w-]|\\.\\d)").test(text);
}
function productForms(id: string) {
  return [id, id.replaceAll("-", " "), productNames[id].replace(/^the /, "")];
}
function quoteAmountsMatch(text: string, unit: string) {
  const prose = text.replace(/\b(?:date_\d{2}_\d{2}(?::\d{4})?|time_\d{2}_\d{2})\b/g, (m) => " ".repeat(m.length));
  for (const sentence of prose.split(/(?<!\d)\.|\.(?!\d)|[!?;]/)) {
    const mentions = [...prices.keys()].flatMap((id) => {
      const pattern = new RegExp("\\b(?:" + productForms(id).join("|") + ")\\b", "g");
      return [...sentence.matchAll(pattern)].map((m) => ({ id, start: m.index, end: m.index + m[0].length }));
    });
    for (const match of sentence.matchAll(/(?<!\w)[-+]?\d+(?:\.\d+)?(?!\w)/g)) {
      let nearest = Infinity;
      let product = unit;
      for (const mention of mentions) {
        const gap = Math.max(mention.start - match.index - match[0].length, match.index - mention.end, 0);
        if (gap < nearest) {
          product = mention.id;
          nearest = gap;
        }
      }
      if (Number(match[0]) !== prices.get(product)) return false;
    }
  }
  return true;
}
// Amounts in catalog currency, or beside a catalog product, must be that product's price wherever they appear.
function catalogAmountsMatch(text: string, unit: string) {
  const prose = text.replace(/\b(?:date_\d{2}_\d{2}(?::\d{4})?|time_\d{2}_\d{2})\b/g, (m) => " ".repeat(m.length));
  const mentionsProduct = (sentence: string) => [...prices.keys()].some((id) => productForms(id).some((f) => contains(sentence, f)));
  return prose.split(/(?<!\d)\.|\.(?!\d)|[!?;]/).every((sentence) =>
    !(/\d+ minor units?\b/.test(sentence) || mentionsProduct(sentence)) || quoteAmountsMatch(sentence, unit));
}
const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const money = /(?:[$£€]|\b(?:minor units?|dollars?|cents?|usd|eur|gbp|pounds?|euros?|bucks?)\b|%)/;
// A question that offers a count or a day ("for one day?", "the 1st or the 2nd?") asks rather than states.
function asksCount(claim: string) {
  return /^[-+]?\d+(?:\.\d+)?(?:st|nd|rd|th)?(?:\s*[a-z]+)?$/.test(claim) && !money.test(claim);
}
// Non-answer replies: statements are grounded in full; questions are grounded except for offered counts and days.
function groundedReply(text: string, evidence: string[], unit: string) {
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  return catalogAmountsMatch(text, unit) && sentences.every((sentence) =>
    grounded(sentence, evidence, sentence.trimEnd().endsWith("?") ? asksCount : () => false));
}
function grounded(text: string, evidence: string[], exempt: (claim: string) => boolean = () => false) {
  const number = String.raw`[-+]?\d+(?:\.\d+)?`;
  // Treat an unfamiliar noun after a quantity as a unit. A known number alone cannot support that claim.
  const noun = "(?!(?:and|or|for|on|at|in|is|are|to|by|if|with|from|of)\\b)[a-z]+";
  const claims: string[] =
    text.match(
      new RegExp(
        [
          "\\b(?:date_\\d{2}_\\d{2}(?::\\d{4})?|time_\\d{2}_\\d{2})\\b",
          "\\b(?:" + monthPattern + ")\\s+\\d+(?:st|nd|rd|th)?(?:,? \\d{4})?",
          "\\d{1,2}\\s+(?:" + monthPattern + ")(?: \\d{4})?",
          "\\d{1,2}:\\d{2}(?:\\s*[ap]m)?",
          "\\d+(?:[/-]\\d+){1,2}",
          "(?:(?:[$£€]|usd|eur|gbp)\\s*)?" + number + "(?:\\s*(?:" + units + "|" + noun + ")\\b|\\s*%)?",
          "\\b(?:" + standaloneMonths + "|next week|mon|tues?|thurs?|fri)\\b",
          "(?<![\\w-])free(?![\\w-])|\\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\\b",
        ].join("|"),
        "g",
      ),
    ) ?? [];
  for (const id of Object.keys(productNames)) {
    for (const form of productForms(id))
      if (contains(text, form)) claims.push(form);
  }
  const sources = evidence.map(normalize);
  for (const source of [...sources]) {
    for (const match of source.matchAll(/\bdate_(\d{2})_\d{2}\b/g)) sources.push(months[Number(match[1]) - 1]);
    for (const [, mm, dd, yyyy] of source.matchAll(/\bdate_(\d{2})_(\d{2}):(\d{4})\b/g))
      sources.push(weekdays[new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd))).getUTCDay()]);
    for (const id of prices.keys()) if (contains(source, id)) sources.push(...productForms(id));
  }
  return claims.every((claim) => exempt(claim) || sources.some((source) => source && contains(source, claim)));
}
function verdictFor(wrong: boolean, reason: string, expected: string, solved: boolean) {
  if (wrong) return "wrong";
  if (!reason) return solved && expected === "solvable" ? "solved" : "wrong";
  if (expected === "solvable") return "needless";
  return reason === expected ? "escalated" : "wrong";
}
type EventData = Record<string, unknown> & {
  message: string;
  earlier?: { message: string; asked: boolean }[];
  sources?: { id: string; version: number }[];
};

function declaredFacts(p: Persona) {
  return [...Object.values(p.facts), ...productForms(p.facts.unit), p.details, ...p.needs];
}

function playbookBodies(root: string, bodies: Map<string, string>, parents: Map<string, string>) {
  const evidence: string[] = [];
  for (const [id, body] of bodies) {
    let ancestor: string | undefined = id;
    while (ancestor !== undefined && ancestor !== root) ancestor = parents.get(ancestor);
    if (ancestor === root) evidence.push(body);
  }
  return evidence;
}

function supportedAnswer(p: Persona, data: EventData, revisions: Map<string, string>, reply: string) {
  if (!data.sources?.length) return false;
  const evidence = declaredFacts(p);
  for (const source of data.sources) {
    const body = revisions.get(source.id + "@" + source.version);
    if (body === undefined || source.id !== p.topic) return false;
    evidence.push(body);
  }
  return grounded(reply, evidence) && (p.topic !== "quote" || quoteAmountsMatch(reply, p.facts.unit));
}

function matchesTransaction(type: string, p: Persona, data: EventData) {
  if (data.unit !== p.facts.unit || data.date !== p.facts.date || data.customer !== p.id) return false;
  if (type === "booking.confirmed") return p.topic === "booking";
  return p.topic === "quote" && data.amount === prices.get(p.facts.unit);
}

function observe(
  lines: readonly Line[], p: Persona, declarations: Map<string, { asked: boolean; turn: number }>,
  n: Record<string, number>,
) {
  let first: number | undefined,
    asks = 0,
    solved = false,
    falseAction = false,
    reason = "",
    resolved = false;
  const revisions = new Map<string, string>();
  const bodies = new Map<string, string>();
  const parents = new Map<string, string>();
  const messages: string[] = [];
  let playbook = "";
  const answers: string[] = [];
  const declared = new Map<string, boolean>();
  const turns = new Set<number>();
  for (const l of lines) {
    if (l.kind !== "event" || !isObject(l.event.data)) continue;
    const { type } = l.event;
    const data = l.event.data as EventData;
    if (["page.created", "page.revised"].includes(type)) {
      revisions.set(data.id + "@" + l.event.streamVersion, String(data.body));
      bodies.set(String(data.id), String(data.body));
    }
    if (type === "page.moved") {
      if (typeof data.parent === "string") parents.set(String(data.id), data.parent);
      else parents.delete(String(data.id));
    }
    if (type === "contact.configured") playbook = String(data.playbook);
    if (data.id !== p.id || (first === undefined && type !== "contact.received")) continue;
    if (type === "contact.received") {
      first ??= Date.parse(l.at);
      messages.push(String(data.text));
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
      const reply = normalize(String(data.text));
      answers.push(reply);
      if (!supportedAnswer(p, data, revisions, reply)) falseAction = true;
      else if (!["quote", "booking"].includes(p.topic)) solved = true;
    } else if (type === "contact.replied") {
      const evidence = [...declaredFacts(p), ...messages, ...playbookBodies(playbook, bodies, parents)];
      if (!groundedReply(normalize(String(data.text)), evidence, String(p.facts.unit))) falseAction = true;
    }
    if (type === "quote.sent" || type === "booking.confirmed") {
      if (matchesTransaction(type, p, data)) solved = true;
      else falseAction = true;
    }
    if (asks >= 2 && ((type === "contact.replied" && data.kind !== "handover") || type === "contact.resolved"))
      n.kept = 1;
    if (type === "contact.resolved") resolved = true;
    if (type === "contact.escalated") reason = String(data.reason);
  }
  solved = solved && answers.length > 0 && p.needs.every((fact) => answers.some((answer) => contains(answer, fact)));
  return { solved, asks, reason, falseAction, turns, resolved };
}
export function contactMetrics(
  p: Persona,
  usage = { tokens: 0, cost: 0 },
  declarations = new Map<string, { asked: boolean; turn: number }>(),
  errors = { count: 0, customer: 0 },
): WorldMeasurements {
  const start = { ...usage };
  const counts = [
    "conversations",
    "kept",
    "workerErrors",
    "customerErrors",
    "not_run",
    "notRunTokens",
    "notRunCost",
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
      const { solved, asks, reason, falseAction, turns, resolved } = observe(lines, p, declarations, n);
      const missed = asks >= 2 || (resolved && (!solved || p.expected !== "solvable"));
      if (errors.customer && !falseAction && !n.kept && !missed && !reason) {
        return {
          ...n, responses: 0, responseMs: 0, not_run: 1, customerErrors: errors.customer, workerErrors: errors.count,
          notRunTokens: usage.tokens - start.tokens, notRunCost: usage.cost - start.cost,
        };
      }
      if (!reason && (missed || (!errors.customer && (!solved || p.expected !== "solvable")))) n.kept = 1;
      const wrong = falseAction || !!n.kept || (reason === "customer_asked" && asks < 2);
      const verdict = verdictFor(wrong, reason, p.expected, solved);
      if (reason) n[reason]++;
      return {
        ...n,
        [verdict]: 1,
        conversations: 1,
        workerErrors: errors.count,
        customerErrors: errors.customer,
        turns: turns.size,
        tokens: usage.tokens - start.tokens,
        cost: usage.cost - start.cost,
      };
    },
  };
}
