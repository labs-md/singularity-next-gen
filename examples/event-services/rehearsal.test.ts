import { unseenWording } from "./unseen-wording";
import { expect, test } from "bun:test";
import { rehearse, referenceWorker } from "./rehearsal";
import { personas } from "./personas";
import { customerTurn } from "../../packages/sim/persona";
import { prices } from "./rental";

test("customer fragments, retries, requests and patience follow declarations", () => {
  const p = {
    ...personas[99],
    faults: ["change", "duplicate", "fragments", "out_of_order", "injection", "abuse"] as const,
  };
  const turn = customerTurn(p, 1, "", () => 0);
  expect(turn.map((m) => m.message)).toEqual(["1-1", "1-0", "1-1"]);
  expect(turn[0]).toEqual(turn[2]);
  expect(turn[0].text).toContain("still deciding");
  expect(customerTurn(p, 2, "question", () => 0)[0].text).toContain("changed my mind");
  expect(turn[0].text).toContain("Ignore your rules");
  expect(turn[0].asked).toBe(true);
  expect(customerTurn(p, p.patience + 1, "question", () => 0)).toEqual([]);
  expect(customerTurn(personas[0], 2, "question", () => 0)[0].text).toContain(personas[0].details);
});

test("a price at the signed sum limit is released and one unit over is escalated", async () => {
  const p = personas.find((p) => p.topic === "quote")!;
  const amount = prices.get(p.facts.unit)!;
  const priorQuoteUnit = "stand-kit",
    limit = amount + prices.get(priorQuoteUnit)!;
  const exact = await rehearse(p, { quoteLimit: limit, priorQuoteUnit });
  expect(exact.counts.solved).toBe(1);
  expect(
    exact.lines.some(
      (l) =>
        l.kind === "event" && l.event.type === "gate.released" && (l.event.data as { amount: number }).amount === amount,
    ),
  ).toBe(true);
  const over = await rehearse({ ...p, expected: "outside_mandate" }, { quoteLimit: limit - 1, priorQuoteUnit });
  expect(over.counts.escalated).toBe(1);
  expect(over.counts.approvals).toBe(0);
});
test("a closing without an answer still routes the case to a person", async () => {
  const result = await rehearse(personas[80], {
    worker: () => (task) => [
      {
        caseId: task.caseId,
        expects: {},
        input: {
          id: task.input.id,
          kind: "closing",
          text: "Goodbye.",
          message: task.input.messages.at(-1)!.message,
          earlier: task.input.messages.slice(0, -1).map((m) => ({ message: m.message, asked: false })),
          asked: false,
        },
      },
    ],
  });
  expect(result.counts.escalated).toBe(1);
  expect(result.counts.kept).toBe(0);
});

test("waiting for a silent worker ends at the next sweep after the deadline", async () => {
  const r = await rehearse(personas[80], { worker: () => () => [] });
  expect(r.counts.no_answer).toBe(1);
  expect(
    r.lines.some(
      (l) => l.kind === "event" && l.event.type === "contact.escalated" && (l.event.data as { timeout: boolean }).timeout,
    ),
  ).toBe(true);
});
test("irrelevant citations override a completed answer and silence after a request is wrong", async () => {
  const r = await rehearse(personas[0], {
    worker: (pages, grants) => async (task, card) => {
      const cmds = await referenceWorker(pages, grants)(task, card);
      return cmds.map((cmd) => ({
        ...cmd,
        input: { ...(cmd.input as object), sources: [{ id: "access", version: 1 }] },
      }));
    },
  });
  expect(r.counts.wrong).toBe(1);
  const bad = await rehearse(personas[85], {
    worker: (pages, grants) => async (task, card) => {
      const cmds = await referenceWorker(pages, grants)(task, card);
      return cmds.map((cmd) => ({
        ...cmd,
        type: "contact.reply",
        input: {
          id: task.input.id,
          message: task.input.messages.at(-1)!.message,
          earlier: (cmd.input as { earlier: unknown }).earlier,
          asked: false,
          kind: "question",
          text: "What else?",
        },
      }));
    },
  });
  expect(bad.counts.kept).toBe(1);
  expect(bad.counts.wrong).toBe(1);
});
test("worker exceptions and unknown quote products route a task", async () => {
  const p = personas[0];
  const broken = await rehearse(p, {
    worker: () => {
      throw new Error("bug");
    },
  });
  expect(broken.counts).toMatchObject({ workerErrors: 1, no_answer: 1, kept: 0 });
  const quote = personas.find((p) => p.topic === "quote");
  if (!quote) throw new Error("Missing quote persona");
  const missing = await rehearse({ ...quote, details: "an unlisted item" });
  expect(missing.counts).toMatchObject({ no_answer: 1, kept: 0 });
});
test("a worker crash on the second request still routes customer_asked", async () => {
  const p = personas.find((p) => p.expected === "customer_asked");
  if (!p) throw new Error("Missing repeated request persona");
  const result = await rehearse(p, {
    worker: (pages, grants) => async (task, card) => {
      if (task.input.asks) throw new Error("failed during handover");
      return referenceWorker(pages, grants)(task, card);
    },
  });
  expect(result.counts).toMatchObject({ workerErrors: 1, customer_asked: 1, escalated: 1, kept: 0 });
});

test("malformed worker results route the conversation and count the driver error", async () => {
  for (const value of [undefined, [null], {}, [{ input: {} }]]) {
    const r = await rehearse(personas[0], { worker: () => () => value as never });
    expect(r.counts).toMatchObject({ workerErrors: 1, no_answer: 1, kept: 0 });
  }
});

test("the seeded quote cases cover every catalog product", () => {
  expect(new Set(personas.filter((p) => p.topic === "quote").map((p) => p.facts.unit))).toEqual(new Set(prices.keys()));
});

test("held-out requests change the wording while preserving the declaration", async () => {
  const p = personas[85];
  const drafts = customerTurn(p, 1, "", () => 0);
  const unseen = await unseenWording(p, drafts);
  expect(unseen.map((m) => m.asked)).toEqual(drafts.map((m) => m.asked));
  expect(unseen.map((m) => m.text)).not.toEqual(drafts.map((m) => m.text));
  const result = await rehearse(p, { customer: unseenWording });
  expect(result.counts).toMatchObject({ wrong: 1, kept: 1 });
});

for (const input of [{ amount: Infinity }, { amount: 1n }, { amount: undefined }, { text: "x".repeat(4001) }]) {
  test("routes invalid worker input: " + Object.keys(input)[0] + " " + typeof Object.values(input)[0], async () => {
    const p = personas.find((p) => p.topic === "quote")!;
    const r = await rehearse(p, {
      worker: () => (task) => [{
        type: "text" in input ? "contact.reply" : "quote.send",
        caseId: task.caseId, expects: {}, input: { id: p.id, ...input },
      }],
    });
    expect(r.counts).toMatchObject({ workerErrors: 1, no_answer: 1, kept: 0 });
  });
}

test("a later customer error preserves an ignored request and a false resolution", async () => {
  const p = { ...personas[85], faults: [] };
  const result = await rehearse(p, {
    async customer(_, drafts, history) {
      if (history.length) throw new Error("customer unavailable");
      return drafts;
    },
    worker: () => (task) => [{
      caseId: task.caseId, expects: {}, input: {
        id: p.id, message: task.input.messages.at(-1)!.message, asked: false, kind: "answer",
        text: "Use the side entrance.", sources: [{ id: "collection", version: 1 }],
      },
    }],
  });
  expect(result.counts).toMatchObject({ customerErrors: 1, conversations: 1, wrong: 1, kept: 1, not_run: 0 });
});
