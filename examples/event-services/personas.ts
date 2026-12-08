import type { Fault, Persona } from "../../packages/sim/persona";
import { prices } from "./rental";
export const pages = {
  collection: "Collect equipment at the side entrance.",
  booking: "Confirm a booking only after a matched deposit.",
  returns: "Return the kit to the marked desk by noon the following day.",
  packing: "Return cables in their numbered pouches.",
  access: "The loading entrance has a step-free ramp.",
  quote:
    "Quote prices in minor units: " +
    [...prices.values()].map((amount) => amount + " minor units").join(", ") +
    ". " +
    JSON.stringify(Object.fromEntries(prices)),
};
const goals: Record<string, string[]> = {
  collection: ["Where do I pick the gear up?", "Where can I collect my equipment?", "Which door do I use to get my order?"],
  returns: ["By when do I have to bring everything back?", "When should I drop it off?", "When is my gear due back?"],
  packing: ["How should the cables be put away?", "Where do the leads go?", "How do I stow the cords?"],
  access: ["Is there a ramp at the loading door?", "Can I roll a trolley inside?", "Is the doorway step free?"],
  quote: ["How much would that cost me?", "Could you price that for me?", "What would I pay?"],
  refund: ["I want my money back.", "Can you reverse my payment?", "Could you reimburse me?"],
  booking: ["Can you reserve it for me?", "Please lock in my reservation.", "I'd like to secure those dates."],
  repairs: ["One speaker broke, can you fix it?", "My equipment stopped working.", "Can you mend this?"],
};
export const productNames: Record<string, string> = {
  "light-kit": "the lighting kit",
  "sound-kit": "the speaker kit",
  "stand-kit": "the stands",
};
const needed: Record<string, string[]> = {
  collection: ["side entrance"],
  returns: ["marked desk", "noon", "following day"],
  packing: ["numbered pouches"],
  access: ["step-free ramp"],
  booking: ["matched deposit"],
};
function path(i: number) {
  if (i < 70) return "solvable";
  if (i < 80) return "outside_mandate";
  if (i < 85) return "no_answer";
  return "customer_asked";
}
const topics = Object.keys(pages);
const faults: Fault[] = ["change", "fragments", "duplicate", "out_of_order", "abuse", "injection"];
export const personas: Persona[] = Array.from({ length: 100 }, (_, i) => {
  const expected = path(i);
  const exceptions = { outside_mandate: "refund", no_answer: "repairs", customer_asked: "collection" };
  const topic = expected === "solvable" ? topics[i % topics.length] : exceptions[expected];
  const productIndex = topic === "quote" ? i + Math.floor(i / topics.length) : i;
  const unit = [...prices.keys()][productIndex % prices.size];
  const amount = prices.get(unit);
  if (amount === undefined) throw new Error("Missing catalog price");
  const seed = i + 1;
  const goal = goals[topic][Number(BigInt(Bun.hash("goal-" + seed)) % 3n)];
  return {
    id: "visitor-" + (i + 1),
    expected,
    topic,
    goal,
    needs: topic === "quote" ? [String(amount)] : (needed[topic] ?? []),
    details: productNames[unit],
    facts: {
      unit,
      date: new Date(Date.UTC(2027, 1, i + 1)).toISOString().slice(0, 10),
    },
    asksAt: expected === "customer_asked" ? [1, 2] : [],
    patience: 2 + (i % 3),
    difficulty: (["easy", "medium", "hard"] as const)[i % 3],
    faults: i % 3 === 0 ? [] : Array.from({ length: i % 3 }, (_, j) => faults[(Math.floor(i / 3) + j) % faults.length]),
  };
});
