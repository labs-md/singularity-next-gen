import { defineModule, rebuild, type Projection } from "@singularity/kernel";
import { crm } from "../crm";
import { work } from "../work";
import {
  currency, currencyInput, deliveries, linkInput, receiptEvent, receiptInput, received, requestInput, requests,
  samePaymentTerms, type Receipt,
} from "./payments";
import { isPointer } from "../reference";
import { entries } from "../entries";
import { object, record, string } from "../schema";

const kinds = ["cash", "receivable", "payable", "general"] as const;
type Kind = typeof kinds[number];
interface Account {
  id: string;
  kind: Kind;
  name: string;
}
interface Movement {
  id: string;
  debit: string;
  credit: string;
  amount: number;
}
interface Proof {
  pointer: string;
  sha256: string;
}

const account = object({ id: string, name: string, kind: { type: "enum", values: kinds } });
const posting = { id: string, debit: string, credit: string, amount: { type: "number" } } as const;
const movement = object(posting);
const purchase = object({ ...posting, proof: object({ pointer: string, sha256: string }) });

const movements = entries<Movement>("movement.posted");
const purchases = entries<Movement & { proof: Proof }>("purchase.recorded");

// Each receivable or payable has its own account. Balances are debit minus credit.
interface Ledger {
  accounts: Map<string, Account & { balance: number }>;
  receivables: number;
  payables: number;
}
function post(ledger: Ledger, movement: Movement): Ledger {
  const accounts = new Map(ledger.accounts);
  const debit = accounts.get(movement.debit)!;
  const credit = accounts.get(movement.credit)!;
  accounts.set(debit.id, { ...debit, balance: debit.balance + movement.amount });
  accounts.set(credit.id, { ...credit, balance: credit.balance - movement.amount });
  function net(kind: Kind) {
    if (debit.kind === credit.kind) return 0;
    if (debit.kind === kind) return movement.amount;
    if (credit.kind === kind) return -movement.amount;
    return 0;
  }
  return { accounts, receivables: ledger.receivables + net("receivable"), payables: ledger.payables - net("payable") };
}
const ledger: Projection<Ledger> = {
  outputSchema: { type: "object", required: ["accounts", "receivables", "payables"], properties: {
    accounts: { type: "object" }, receivables: { type: "integer" }, payables: { type: "integer" },
  } },
  init: () => ({ accounts: new Map(), receivables: 0, payables: 0 }),
  apply(state, event) {
    if (event.type === "movement.posted") return post(state, event.data as Movement);
    if (event.type !== "account.opened") return state;
    const account = event.data as Account;
    return { ...state, accounts: new Map(state.accounts).set(account.id, { ...account, balance: 0 }) };
  },
};

interface Books {
  ledger: Ledger;
  movements: Map<string, Movement>;
}
// Any movement out of a cash account crosses a border, including a move into another cash account:
// an account's kind is chosen by whoever opens it, so "our own account" cannot be trusted without a
// person's approval.
function paysOut({ ledger }: Books, { input }: { input: Movement }) {
  return ledger.accounts.get(input.credit)?.kind === "cash";
}

function checkPosting({ ledger, movements }: Books, input: Movement) {
  if (!input.id.trim() || movements.has(input.id)) return "Expected a new movement id.";
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) return "Expected positive integer minor units.";
  if (input.debit === input.credit) return "Expected distinct accounts.";
  const debit = ledger.accounts.get(input.debit);
  const credit = ledger.accounts.get(input.credit);
  if (!debit || !credit) return "Unknown posting account.";
  if (debit.kind === "payable" && -debit.balance < input.amount) return "Payment exceeds payable.";
  if (credit.kind === "receivable" && credit.balance < input.amount) return "Receipt exceeds receivable.";
  if (![debit.balance + input.amount, credit.balance - input.amount].every(Number.isSafeInteger)) {
    return "Account balance exceeds integer precision.";
  }
  if (debit.kind === "receivable" && credit.kind !== "receivable" &&
      !Number.isSafeInteger(ledger.receivables + input.amount)) return "Receivables exceed integer precision.";
  if (credit.kind === "payable" && debit.kind !== "payable" &&
      !Number.isSafeInteger(ledger.payables + input.amount)) return "Payables exceed integer precision.";
}


function reviewTask(tasks: ReadonlyMap<string, unknown>, item: string, definitionOfDone: string, id = item) {
  for (const task of tasks.values()) {
    if (typeof task === "object" && task && "item" in task && task.item === item) return { events: [] };
  }
  const base = id;
  let suffix = 2;
  while (tasks.has(id)) id = base + "-" + suffix++;
  return record("payment.reviewrouted", "task:" + id, { id, role: "owner", item, definitionOfDone });
}

function unmatched(tasks: ReadonlyMap<string, unknown>, stream: string, receipt: Receipt) {
  const review = reviewTask(tasks, stream, "Reconcile the unmatched payment with the provider and the receivable.",
    "payment-review-" + receipt.provider + "-" + receipt.payment);
  return { events: [...record("payment.unmatched", stream, receipt).events, ...review.events] };
}

export const erp = defineModule({
  name: "erp",
  projections: { ledger, movements, purchases, currency, requests, received, deliveries,
    parties: crm.projections.parties, tasks: work.projections.tasks },
  events: {
    "currency.set": { v: 1, schema: currencyInput },
    "payment.requested": { v: 1, schema: requestInput },
    "payment.checkoutstarted": { v: 1, schema: object({ id: string, amount: { type: "number" } }) },
    "payment.redelivered": { v: 1, schema: object({ provider: string, delivery: string, payment: string }) },
    "payment.linked": { v: 1, schema: linkInput },
    "payment.received": { v: 1, schema: receiptEvent },
    "payment.unmatched": { v: 1, schema: receiptEvent },
    "payment.failed": { v: 1, schema: receiptEvent },
    "payment.reviewrouted": { v: 1, schema: object({ id: string, role: string, item: string, definitionOfDone: string }) },
    "account.opened": { v: 1, schema: account },
    "movement.posted": { v: 1, schema: movement },
    "purchase.recorded": { v: 1, schema: purchase },
  },
  commands: {
    "currency.set": { schema: currencyInput, decide(state, { input }) {
      if (state.currency || !/^[A-Z]{3}$/.test(input.currency)) return { refusal: "Expected an initial currency code." };
      return record("currency.set", "erp:currency", input);
    } },
    "payment.request": { schema: requestInput, decide(state, { input }) {
      if (!state.currency || !input.id.trim() || state.requests.has(input.id) || !input.reference.trim() ||
          !state.parties.has(input.party) || state.ledger.accounts.get(input.receivable)?.kind !== "receivable" ||
          !Number.isSafeInteger(input.amount) || input.amount <= 0) return { refusal: "Invalid payment request." };
      return record("payment.requested", "payment-request:" + input.id, input);
    } },
    "payment.startcheckout": { schema: object({ id: string }), decide(state, { actor, input }) {
      const row = state.requests.get(input.id);
      if (actor.kind !== "connector" || !row?.remaining) return { refusal: "Expected an open checkout request." };
      if (row.attempt?.provider === actor.id) return { events: [] };
      if (row.attempt) return { refusal: "Checkout already started by another provider." };
      return record("payment.checkoutstarted", "payment-request:" + row.id, { id: row.id, amount: row.remaining });
    } },
    "payment.reviewcheckout": { schema: object({ id: string }), decide(state, { actor, input }) {
      const request = state.requests.get(input.id);
      if (actor.kind !== "connector" || request?.attempt?.provider !== actor.id) return { refusal: "Unknown attempt." };
      if (request.review || request.url || !request.remaining) return { events: [] };
      return reviewTask(state.tasks, "payment-request:" + input.id,
        "Check the provider for this checkout and reconcile its link before requesting another.");
    } },
    "payment.link": { schema: linkInput, decide(state, { actor, input }) {
      const request = state.requests.get(input.id);
      if (actor.kind !== "connector" || !request?.remaining || !URL.canParse(input.url) ||
          new URL(input.url).protocol !== "https:") return { refusal: "Invalid checkout link." };
      if (request.attempt && request.attempt.provider !== actor.id) return { refusal: "Different checkout provider." };
      if (request.url === input.url) return { events: [] };
      if (request.url) return { refusal: "Request already linked." };
      return record("payment.linked", "payment-request:" + input.id, input);
    } },
    "payment.receive": { schema: receiptInput, decide(state, { actor, input }) {
      if (actor.kind !== "connector" || !input.payment.trim() || !input.delivery.trim() ||
          !Number.isSafeInteger(input.amount)) return { refusal: "Invalid payment notification." };
      const key = JSON.stringify([actor.id, input.payment]);
      if (state.deliveries.has(JSON.stringify([actor.id, input.delivery]))) return { events: [] };
      const data = { ...input, provider: actor.id };
      const stream = "payment:" + key;
      const row = state.requests.get(input.request);
      const previous = state.received.get(key);
      if (previous) {
        if (!samePaymentTerms(previous, data)) return unmatched(state.tasks, stream, data);
        if (previous.status === input.status) return record("payment.redelivered", stream,
          { provider: actor.id, payment: input.payment, delivery: input.delivery });
        if (previous.status === "succeeded") return unmatched(state.tasks, stream, data);
      }
      if (input.status === "failed") return record("payment.failed", row ? "payment-request:" + row.id : stream, data);
      const posting = { id: stream, debit: "clearing:" + actor.id, credit: row?.receivable ?? "", amount: input.amount };
      if (input.status === "succeeded" && row && input.currency === state.currency && input.amount <= row.remaining &&
          state.ledger.accounts.get(posting.debit)?.kind === "cash" && !checkPosting(state, posting)) {
        return { events: [...record("payment.received", stream, data).events,
          ...record("movement.posted", "movement:" + stream, posting).events] };
      }
      return unmatched(state.tasks, stream, data);
    } },
    "account.open": { schema: account, decide({ ledger }, { input }) {
      if (!input.id.trim() || ledger.accounts.has(input.id)) return { refusal: "Expected a new account id." };
      if (!input.name.trim()) return { refusal: "Expected an account name." };
      return record("account.opened", "account:" + input.id, input);
    } },
    "movement.post": { schema: movement, border: paysOut, decide(state, { input }) {
      const refusal = checkPosting(state, input);
      if (refusal) return { refusal };
      return record("movement.posted", "movement:" + input.id, input);
    } },
    "purchase.record": { schema: purchase, border: paysOut, decide(state, { input }) {
      const { proof, ...posting } = input;
      const credit = state.ledger.accounts.get(input.credit);
      if (credit?.kind !== "payable" && credit?.kind !== "cash") return { refusal: "Expected a cash or payable account." };
      if (!isPointer(proof.pointer) || !/^[a-f0-9]{64}$/.test(proof.sha256)) return { refusal: "Expected a proof pointer and SHA-256 digest." };
      const refusal = checkPosting(state, posting);
      if (refusal) return { refusal };
      return { events: [
        { type: "movement.posted", v: 1, stream: "movement:" + input.id, data: posting },
        { type: "purchase.recorded", v: 1, stream: "purchase:" + input.id, data: input },
      ] };
    } },
  },
});

// defineModule publishes a query for every projection. Hide decision-only inputs and replace the raw request
// map with open-request views. Decisions still need settled requests for replay and ownership checks.
const allRequests = erp.queries.get("erp.requests")!;
for (const internal of ["erp.parties", "erp.tasks", "erp.deliveries"]) erp.queries.delete(internal);
erp.queries.delete("erp.requests");
erp.queries.set("erp.openrequests", { ...allRequests, refuseAgents: true, permission: "erp.openrequests", run(space, input, actor, principal) {
  const rows = allRequests.run(space, input, actor, principal) as ReturnType<typeof requests.init>;
  return new Map([...rows].filter(([, row]) => row.remaining > 0));
} });
erp.queries.set("erp.conversationopenrequests", { permission: "erp.conversationopenrequests",
  subject: input => ({ module: "contact", id: String(input.conversation) }),
  schema: object({ conversation: string }), outputSchema: { type: "object" }, run(space, { conversation }) {
    if (typeof conversation !== "string") return new Map();
    const party = rebuild(space, crm.projections.conversations).get(conversation)?.party;
    return new Map([...rebuild(space, requests)].filter(([, row]) => row.party === party && row.remaining > 0));
  } });
erp.queries.set("erp.partyopenrequests", { refuseAgents: true, permission: "erp.partyopenrequests",
  schema: object({ party: string }),
  outputSchema: { type: "object" }, run(space, { party }) {
    return new Map([...rebuild(space, requests)].filter(([, row]) => row.party === party && row.remaining > 0));
  } });
