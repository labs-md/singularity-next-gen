# 0006. Simulator first, then shadow, then live

- Status: accepted
- Date: 2026-12-06

## Context

Changing a system that runs real work has real consequences. A change needs a place to fail safely.

## Decision

Every change runs in the simulator first. A new task then runs in shadow mode on real inputs without acting. It is switched on only when its results match what a person would have done, one task at a time. The loop runs by hand before anything is automated.

## Consequences

- Scenarios that find faults become permanent checks.
- Automation is added only when the log holds enough real data to justify it.
