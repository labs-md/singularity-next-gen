import type { Projection } from "@singularity/kernel";
import { object, string } from "../schema";

const amount = { type: "number" } as const;
export const currencyInput = object({ currency: string });
export const requestInput = object({ id: string, party: string, amount, receivable: string, reference: string });
export const linkInput = object({ id: string, url: string });
export const receiptInput = object({ request: string, payment: string, delivery: string, amount, currency: string,
  status: { type: "enum", values: ["succeeded", "failed"] } });
export const receiptEvent = object({ ...receiptInput.properties, provider: string });

export interface PaymentRequest {
  id: string; party: string; amount: number; receivable: string; reference: string;
}
export interface Receipt {
  provider: string; request: string; payment: string; delivery: string; amount: number; currency: string;
  status: string;
}
export const currency: Projection<string> = {
  outputSchema: { type: "string" }, init: () => "",
  apply: (state, e) => e.type === "currency.set" ? (e.data as { currency: string }).currency : state,
};
interface OpenRequest extends PaymentRequest {
  remaining: number; url?: string; review?: string; attempt?: { provider: string; at: string; amount: number };
}
export const requests: Projection<Map<string, OpenRequest>> = {
  outputSchema: { type: "object" }, init: () => new Map(),
  apply(state, e) {
    if (e.type === "payment.requested") {
      const row = e.data as PaymentRequest;
      return new Map(state).set(row.id, { ...row, remaining: row.amount });
    }
    if (e.type === "payment.reviewrouted") {
      const { id: review, item } = e.data as { id: string; item: string };
      if (!item.startsWith("payment-request:")) return state;
      const id = item.slice("payment-request:".length);
      return new Map(state).set(id, { ...state.get(id)!, review });
    }
    if (e.type === "payment.checkoutstarted") {
      const { id, amount } = e.data as { id: string; amount: number };
      return new Map(state).set(id, { ...state.get(id)!, attempt: { provider: e.actor.id, at: e.at, amount } });
    }
    if (e.type === "payment.linked") {
      const { id, url } = e.data as { id: string; url: string };
      return new Map(state).set(id, { ...state.get(id)!, url });
    }
    if (e.type !== "payment.received") return state;
    const { request, amount } = e.data as Receipt;
    const row = state.get(request)!;
    return new Map(state).set(request, { ...row, remaining: row.remaining - amount });
  },
};
const outcomes = ["payment.received", "payment.unmatched", "payment.failed"];
export const deliveries: Projection<Set<string>> = {
  init: () => new Set(),
  apply(state, event) {
    if (!outcomes.includes(event.type) && event.type !== "payment.redelivered") return state;
    const { provider, delivery } = event.data as Receipt;
    return new Set(state).add(JSON.stringify([provider, delivery]));
  },
};
export function samePaymentTerms(a: Receipt, b: Receipt) {
  return a.amount === b.amount && a.currency === b.currency && a.request === b.request;
}
export const received: Projection<Map<string, Receipt & { outcome: string }>> = {
  outputSchema: { type: "object" }, init: () => new Map(),
  apply(state, e) {
    if (!outcomes.includes(e.type)) return state;
    const row = e.data as Receipt;
    const key = JSON.stringify([row.provider, row.payment]);
    const previous = state.get(key);
    // A contradictory report is retained in history without replacing the receipt used for replay checks.
    if (previous && !(previous.status === "failed" && row.status === "succeeded" && samePaymentTerms(previous, row))) {
      return state;
    }
    return new Map(state).set(key, { ...row, outcome: e.type });
  },
};
