# 0002. The event log is the source of truth

- Status: accepted
- Date: 2026-12-07

## Context

A prototype kept current state in tables and wrote a log beside it. Its most frequent failure was acting on a quote or approval after the facts behind it had changed. Replays and point-in-time views were also hard to provide.

## Decision

The append-only event log is the source of truth. State is rebuilt from it by projections. Commands are requests; only events change state.

## Consequences

- The simulator can replay real history and add invented events.
- The state at any past time can be rebuilt.
- A fact's version is the position of the event that set it. Work built on an older version is refused.
- Event types are versioned from the first day, because events are kept forever.
