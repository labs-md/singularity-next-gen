# 0001. Intent is the root object

- Status: accepted
- Date: 2026-12-07

## Context

Earlier designs said what the system does and who approves it, but not why. Agents start every session without that reason, and a change that looks obvious can break the reason behind an earlier decision.

## Decision

Intent is the root object. An intent records a goal, why it matters, how it is checked, who owns it, and what evidence would change it. Intents are versioned. Every command names the intent it serves.

## Consequences

- A command without an intent is refused.
- Anything that cannot name the intent it serves is removed.
- Changing an intent is itself recorded, so direction has a history.
