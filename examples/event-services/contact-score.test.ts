import { expect, test } from "bun:test";
import { rehearse } from "./rehearsal";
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
