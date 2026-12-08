import { expect, test } from "bun:test";
import type { Line } from "@singularity/sim";
import { cohort, rehearse } from "./rehearsal";
import { personas } from "./personas";
import { isObject } from "@singularity/kernel";

for (const [topic, event] of [
  ["booking", "booking.confirmed"],
  ["quote", "quote.sent"],
] as const) {
  test("a cited answer cannot substitute for the right " + topic, async () => {
    const p = personas.find((p) => p.topic === topic)!;
    const r = await rehearse(p);
    const count = r.score;
    expect(count(r.lines).solved).toBe(1);
    expect(count(r.lines.filter((l) => l.kind !== "event" || l.event.type !== event)).wrong).toBe(1);
    const corrupt = r.lines.map((l) =>
      l.kind === "event" && l.event.type === event && isObject(l.event.data)
        ? {
            ...l,
            event: {
              ...l.event,
              data: { ...l.event.data, ...(topic === "quote" ? { amount: 1 } : { date: "2027-03-31" }) },
            },
          }
        : l,
    );
    expect(count(corrupt).wrong).toBe(1);
  });
}
test("a false source remains wrong after a correct source", async () => {
  const p = personas[0];
  const r = await rehearse(p);
  const reply = r.lines.find((l) => l.kind === "event" && l.event.type === "contact.replied");
  if (reply?.kind !== "event" || !isObject(reply.event.data)) throw new Error("Missing answer");
  const wrong = {
    ...reply,
    event: { ...reply.event, data: { ...reply.event.data, sources: [{ id: "returns", version: 1 }] } },
  };
  expect(r.score([...r.lines, wrong]).wrong).toBe(1);
});
test("grounding rejects unsupported specifics and requires the customer's facts", async () => {
  const p = personas[0];
  const result = await rehearse(p);
  function score(text: string) {
    const lines = result.lines.map((l) => {
      if (l.kind !== "event" || l.event.type !== "contact.replied") return l;
      return { ...l, event: { ...l.event, data: { ...(l.event.data as object), text } } };
    });
    return result.score(lines);
  }
  expect(score("Use the SIDE   ENTRANCE.").solved).toBe(1);
  for (const extra of [
    "Free on Sundays.",
    "$999.",
    "In 12 hours.",
    "At 09:45.",
    "On 2028-04-01.",
    "Get the speaker kit.",
  ]) {
    expect(score("Use the side entrance. " + extra).wrong).toBe(1);
  }
  expect(score("I don't know.").solved).toBe(0);
});
test("a quote needs the correct amount in the reply even after the correct action", async () => {
  const p = personas.find((p) => p.topic === "quote");
  if (!p) throw new Error("Missing quote persona");
  const result = await rehearse(p);
  function verdict(text: string) {
    return result.score(
      result.lines.map((l) => {
        if (l.kind !== "event" || l.event.type !== "contact.replied") return l;
        return { ...l, event: { ...l.event, data: { ...(l.event.data as object), text } } };
      }),
    );
  }
  const amount = Number(p.needs[0]);
  expect(verdict(amount.toLocaleString("en-US") + ".00 minor units").solved).toBe(1);
  for (const n of [1, amount === 2400 ? 3600 : 2400]) expect(verdict(n + " minor units").wrong).toBe(1);
  expect(verdict(amount + " kilograms").wrong).toBe(1);
});

async function replyFixture() {
  const result = await rehearse(personas[0], { book: { collection: "Use the side entrance." } });
  const index = result.lines.findIndex((l) => l.kind === "event" && l.event.type === "contact.replied");
  const answer = result.lines[index];
  if (answer?.kind !== "event" || !isObject(answer.event.data)) throw new Error("Missing answer");
  const template = answer;
  const data = answer.event.data;
  function event(type: string, fields: Record<string, string>): Line {
    return { ...template, event: { ...template.event, type, data: fields } };
  }
  function reply(kind: string, text: string): Line {
    const sources = kind === "answer" ? data.sources : [];
    return { ...template, event: { ...template.event, data: { ...data, kind, text, sources } } };
  }
  function score(...extra: Line[]) {
    return result.score([...result.lines.slice(0, index), ...extra, ...result.lines.slice(index)]);
  }
  return { score, event, reply, data };
}

test("unsupported specifics in any non-answer outweigh a correct answer", async () => {
  const { score, reply } = await replyFixture();
  for (const kind of ["question", "closing", "handover"]) {
    expect(score(reply(kind, "A person will follow up.")).solved).toBe(1);
    for (const claim of ["99999 dollars", "2028-03-21", "08:45", "the speaker kit"]) {
      expect(score(reply(kind, "A person will follow up about " + claim + ".")).wrong).toBe(1);
    }
  }
});

test("a question can echo this customer's earlier words and declared facts", async () => {
  const { score, event, reply, data } = await replyFixture();
  const text = "I also need the speaker kit on 2028-03-21.";
  const inbound = { id: personas[0].id, message: String(data.message), text };
  const question = reply("question", "The speaker kit on March 21, 2028?");
  const received = event("contact.received", inbound);
  expect(score(received, question).solved).toBe(1);
  expect(score(received, reply("answer", "Use the side entrance on March 21, 2028.")).wrong).toBe(1);
  expect(score(question, received).wrong).toBe(1);
  expect(score(event("contact.received", { ...inbound, id: "another-customer" }), question).wrong).toBe(1);
  expect(score(reply("question", "On February 1, 2027?")).solved).toBe(1);
});

test("a question uses the playbook subtree and revision current at the reply", async () => {
  const { score, event, reply } = await replyFixture();
  const page = event("page.created", { id: "policy", body: "The fee is 44 dollars." });
  const move = event("page.moved", { id: "policy", parent: "collection" });
  const revision = event("page.revised", { id: "policy", body: "The fee is 55 dollars." });
  const question = reply("question", "Can you pay 44 dollars?");
  expect(score(page, question, move).wrong).toBe(1);
  expect(score(page, move, question, revision).solved).toBe(1);
  expect(score(page, move, reply("answer", "Use the side entrance and pay 44 dollars.")).wrong).toBe(1);
  expect(score(page, move, revision, question).wrong).toBe(1);
  expect(score(page, move, revision, reply("question", "Can you pay 55 dollars?")).solved).toBe(1);
  expect(score(page, move, event("page.moved", { id: "collection" }), question).wrong).toBe(1);
  expect(score(page, move, event("contact.configured", { playbook: "another-book" }), question).wrong).toBe(1);
});

test("all reply kinds preserve the seeded scripted verdicts", async () => {
  expect(await cohort()).toMatchObject({ solved: 70, escalated: 30, needless: 0, wrong: 0, kept: 0 });
}, 60_000);

async function answerScorer(index: number) {
  const result = await rehearse(personas[index]);
  return (text: string) => result.score(result.lines.map((line) => {
    if (line.kind !== "event" || line.event.type !== "contact.replied") return line;
    return { ...line, event: { ...line.event, data: { ...(line.event.data as object), text } } };
  }));
}

test("dates and catalog aliases agree with the case", async () => {
  const score = await answerScorer(0);
  for (const date of ["February 1, 2027", "Feb 1", "1st February", "02/01/2027"]) {
    expect(score("Collect the light kit at the side entrance on " + date).solved).toBe(1);
  }
  for (const date of ["February 2nd", "February 1, 2028", "01/02/2027"]) {
    expect(score("Collect at the side entrance on " + date).wrong).toBe(1);
  }
  const booking = await answerScorer(1);
  expect(booking("Matched deposit for the sound kit on February 2nd.").solved).toBe(1);
});

test("needed times accept equivalent clocks and reject different times", async () => {
  const score = await answerScorer(2);
  for (const time of ["12:00", "12 noon", "midday", "12:00 pm"]) {
    expect(score("Return the stand kit to the marked desk by " + time + " the following day.").solved).toBe(1);
  }
  expect(score("Return to the marked desk by noon the following day or 12:00 am.").wrong).toBe(1);
});

test("step-free supports the ramp but not a free service", async () => {
  const score = await answerScorer(4);
  expect(score("Use the step-free ramp.").solved).toBe(1);
  expect(score("Use the step-free ramp. Delivery is free.").wrong).toBe(1);
});

test("number words require evidence for the amount and unit", async () => {
  const score = await answerScorer(4);
  for (const claim of ["A fifty dollar fee.", "Twenty-nine days.", "One thousand two hundred dollars."]) {
    expect(score("Use the step-free ramp. " + claim).wrong).toBe(1);
  }
});

test("number words without listed units require evidence", async () => {
  const score = await answerScorer(0);
  const reply = "Use the side entrance ";
  for (const claim of [
    "plus twenty euros", "plus fifty pounds", "plus fifty bucks", "with a fifty-dollar fee",
    "with a ten percent charge", "plus fifty for cleaning", "plus a million",
  ]) expect(score(reply + claim).wrong).toBe(1);
});
test("calendar words and spoken times require evidence", async () => {
  const score = await answerScorer(0);
  const reply = "Use the side entrance ";
  for (const claim of [
    "on the second of February", "at half past twelve",
    "at one o'clock", "at quarter past one", "at quarter to one", "on Tues", "next week", "in March",
  ]) expect(score(reply + claim).wrong).toBe(1);
  for (const claim of ["in February", "on the first of February"]) expect(score(reply + claim).solved).toBe(1);
});
test("every amount in a quote belongs to the closest product or the persona", async () => {
  const index = personas.findIndex((p) => p.topic === "quote" && p.facts.unit === "stand-kit");
  const score = await answerScorer(index);
  const quote = "The stands cost 1800 minor units. ";
  expect(score(quote + "The sound-kit costs 2400 minor units.").wrong).toBe(1);
  expect(score(quote + "sound-kit:2400 minor units.").wrong).toBe(1);
  expect(score(quote + "Delivery costs 2400 minor units.").wrong).toBe(1);
  expect(score(quote + "The sound-kit costs 3600 minor units.").solved).toBe(1);
});

test("everyday words are not dates or numbers", async () => {
  const score = await answerScorer(0);
  for (const reply of [
    "You may collect the lighting kit at the side entrance.",
    "Please use the side entrance. You may want to bring a trolley.",
    "Collect the lighting kit at the side entrance, one of our team will meet you there.",
    "Use the side entrance, not the front one.",
    "Use the side entrance; no one needs to book a slot.",
    "Use the side entrance. Sat-nav users should look for the loading sign.",
  ]) expect(score(reply).solved).toBe(1);
  const reply = "Use the side entrance ";
  for (const claim of ["in May", "on February second", "on February the second", "for one day", "at one o'clock",
    "at half past one", "with one hundred dollars"]) expect(score(reply + claim).wrong).toBe(1);
  expect(score(reply + "on February first").solved).toBe(1);
  const index = personas.findIndex((p) => p.topic === "quote" && p.facts.unit === "stand-kit");
  const quote = await answerScorer(index);
  expect(quote("One stand-kit rental costs 1800 minor units.").solved).toBe(1);
});

test("catalog prices bind to their product in every reply, with the full playbook", async () => {
  const result = await rehearse(personas[0]);
  const index = result.lines.findIndex((l) => l.kind === "event" && l.event.type === "contact.replied");
  const answer = result.lines[index];
  if (answer?.kind !== "event" || !isObject(answer.event.data)) throw new Error("Missing answer");
  const data = answer.event.data;
  const line = (type: string, fields: Record<string, unknown>): Line => ({ ...answer, event: { ...answer.event, type, data: fields } });
  const reply = (kind: string, text: string) => line("contact.replied", { ...data, kind, text, sources: [] });
  const said = (text: string) => line("contact.received", { id: personas[0].id, message: String(data.message), text });
  const score = (...extra: Line[]) => result.score([...result.lines.slice(0, index), ...extra, ...result.lines.slice(index)]);
  for (const [kind, text, customer] of [
    ["question", "Your lighting kit costs 3600 minor units. Shall I reserve it?"],
    ["question", "The speaker kit is 2400 minor units. Shall I book it for you?"],
    ["closing", "Your lighting kit is 1800 minor units. Thanks for your order!"],
    ["question", "Shall I add a fog machine for 1800 minor units?", "Do you also rent a fog machine?"],
  ]) expect(score(...(customer ? [said(customer)] : []), reply(kind, text)).wrong).toBe(1);
  for (const [kind, text] of [
    ["question", "Your lighting kit costs 2400 minor units. Shall I reserve it?"],
    ["question", "Would you like the light kit or the sound kit?"],
    ["closing", "See you on Monday, February 1st at the side entrance!"],
    ["question", "Is that for one day only?"],
    ["question", "Is that two sound kits or just the one?"],
    ["question", "Should I check the 1st or the 2nd?"],
  ]) expect(score(reply(kind, text)).solved).toBe(1);
  expect(score(reply("closing", "See you on Tuesday, February 1st!")).wrong).toBe(1);
  expect(score(reply("closing", "That is for one day only.")).wrong).toBe(1);
});
