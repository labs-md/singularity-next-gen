# 0015. A person can sign a standing mandate instead of each command

- Status: accepted
- Date: 2026-12-07

## Context

[ADR-0005](0005-the-gate-needs-a-person.md) holds every command that crosses a border until a person approves it. That is right for a quote the owner wants to read. It cannot work for a contact center: a business that must approve every reply to a customer is not automated, and the owner has said the contact center must run without their attention.

An outsourced contact center solves this with a statement of work. The client signs the scope once: what agents may say and do, with limits. Inside the scope, agents act. Outside it, they escalate.

## Decision

A person can sign a **mandate**: a standing, scoped, limited and revocable approval for a seat. The gate releases a border command without waiting when an active mandate covers it. It is still only a person's own act that clears the gate; the act is given in advance, for a stated scope, and every released command records the mandate that allowed it.

- A mandate is signed with the person's device key, like an approval, over the space and the mandate's full content. Only a person acting in person can grant or revoke one. Agents cannot.
- A mandate names one seat, the intents it serves, and a list of grants. A grant names a command type, declarative conditions on the command's input, and limits per day (a count, and optionally the sum of a numeric input field). It has an expiry.
- A mandate applies only to tasks the seat holds in **live** mode. Going live still needs evidence.
- A command a mandate covers is still decided by its module. A mandate never overrides a module's refusal.
- A seat's definition says what happens to a border command that no mandate covers: it is held for a person, as before, or refused with `outside_mandate`, so the worker escalates. A contact center uses the second.
- Changing a mandate means signing a new version. A new version shares the day's limits with the versions before it, so re-signing never adds to what a day allows. Only the signer replaces a mandate; any person permitted to revoke can revoke it, and revoking takes effect at once. A mandate also stops applying when its signer loses the roles that permit the command, the delegation is narrowed, or the intent is retired.

## Consequences

- Border commands have two honest paths: approved one by one, or covered by a signed mandate. The log shows which, for every command.
- The simulator's border check accepts a mandate only by verifying it independently: the signature, the conditions against the submitted input, the limits, and that the mandate was active at that time. It judges time by its own clock, and it learns of a revocation from the command a person submitted and the system accepted, not only from what the system recorded.
- Money leaving the business stays behind per-command approval unless a mandate grants it explicitly, with limits.
- "Outside the mandate" becomes the definition of "the worker cannot solve this on its own".
