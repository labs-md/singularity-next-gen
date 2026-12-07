# 0004. One interface for every client

- Status: accepted
- Date: 2026-12-07

## Context

People and agents need the same capabilities. If an action exists only in the app, agents become second-class users, and permissions drift apart between clients.

## Decision

Every client uses one set of operations, exposed as an MCP server, a CLI and an HTTP API. An agent acting for a person holds that person's roles.

## Consequences

- A parity check proves the clients allow and refuse the same things.
- The app is one client among equals.
