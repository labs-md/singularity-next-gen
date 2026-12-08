# 0016. Payment requests and payment links

- Status: accepted
- Date: 2026-12-08

## Context

The contact center's first mandate lets the worker send a customer a link to pay a deposit, and the payment
notification confirms it ([contact center specification](../spec/contact-center.md)). The ERP module has accounts and
movements in integer minor units, with no currency and no notion of a request for payment. The example businesses
match bank receipts to quotes in their own userspace modules.

A payment provider (the first one researched is Recurrente, ticket #16) creates a hosted checkout and returns its URL,
then reports paid or failed payments through signed webhooks. A browser returning to a success page is not proof of
payment.

## Decision

The ERP module gains **payment requests**, and payment providers connect through connectors.

- A space has one **currency**, set once in its ERP settings. Amounts stay integer minor units in that currency. A
  payment in another currency is recorded but never applied.
- A **payment request** names a party, an amount, a receivable account and a reference chosen by the business (for
  example a quote). Opening one is an ordinary command; it moves no money.
- A **payment link** is created by a payment connector for an open request, with the request's id as the provider's
  idempotency key and metadata. Creating a link sends nothing to anyone. Sending the link to a customer is a reply,
  which crosses the border and runs under the seat's mandate like any other.
- A **payment received** is recorded only by a payment connector, from a verified provider notification, naming the
  provider's payment id, amount and currency. When it matches an open request exactly (same request, same currency,
  amount not above what remains), the ERP module posts the movement from the provider's cash account to the request's
  receivable in the same decision. Otherwise it is recorded as unmatched and a task is routed to a person.
- Duplicate notifications are recorded once, keyed by the provider's payment id.
- Refunds, fees and payouts are out of scope for now. Money leaving the business stays behind the gate.

## Consequences

- The worker can ask for a deposit without a person approving each link, and only a verified notification marks it paid.
- Userspace modules react to `payment.received` instead of matching bank lines themselves, where a provider is used.
- A second provider is a second connector with the same contract.
- Multi-currency books remain undecided.
