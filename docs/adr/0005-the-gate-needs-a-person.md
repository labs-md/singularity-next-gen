# 0005. Only a person's own act clears the gate

- Status: accepted
- Date: 2026-12-06

## Context

An agent that can act for a person can also claim that the person approved. A log that records only one actor cannot tell the two apart.

## Decision

Commands that move money, send a message to the outside world, or cannot be undone wait at the gate. Only an act the kernel can tie to the person clears it. Every event records both the actor and the principal.

## Consequences

- An agent can prepare and request. It cannot approve.
- Agents have their own identities.
