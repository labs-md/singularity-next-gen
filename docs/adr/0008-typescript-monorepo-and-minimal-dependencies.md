# 0008. One TypeScript monorepo with minimal dependencies

- Status: accepted
- Date: 2026-12-07

## Context

Earlier work spread across languages and repositories. Each dependency is also a long-term cost.

## Decision

Singularity is one TypeScript monorepo. Infrastructure is written with Alchemy. The app UI uses Vercel's AI SDK UI. Every dependency is justified in the pull request that adds it.

## Consequences

- The runtime and the event store are decided on the roadmap.
