# 0003. No business vocabulary in the kernel

- Status: accepted
- Date: 2026-12-07

## Context

In a prototype, sales logic ended up inside the kernel. That made the kernel hard to verify on its own and tied it to one kind of business.

## Decision

The kernel contains only intents, command intake, the gate, the event log and catalog, projections, subscriptions and capacity. Business vocabulary lives in modules. Outside services are reached through drivers.

## Consequences

- The kernel can be verified without any business module.
- A space with unusual needs replaces a module instead of changing the kernel.
