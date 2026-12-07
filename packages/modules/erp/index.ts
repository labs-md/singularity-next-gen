import { defineModule, type Projection } from "@singularity/kernel";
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

// Proof is a reference to a file kept elsewhere, never the file itself: short, printable, and not inline data.
function isPointer(value: string) {
  return value.length <= 2048 && /^[A-Za-z0-9][\x21-\x7e]*$/.test(value) && !/^data:/i.test(value);
}

export const erp = defineModule({
  name: "erp",
  projections: { ledger, movements, purchases },
  events: {
    "account.opened": { v: 1, schema: account },
    "movement.posted": { v: 1, schema: movement },
    "purchase.recorded": { v: 1, schema: purchase },
  },
  commands: {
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
