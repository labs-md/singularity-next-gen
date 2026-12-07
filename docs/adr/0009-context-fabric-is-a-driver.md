# 0009. The context fabric is a driver, developed as its own project

- Status: accepted
- Date: 2026-12-06

## Context

Context has to reach every layer: people and agents starting work, modules, the kernel, the simulator, workers and outside systems. It is also useful outside Singularity.

## Decision

The kernel defines the context contract: boot, recall, capture, resolve and push. The default implementation is UNVRS, developed in its own repository and included here as a git submodule.

## Consequences

- UNVRS can be used on its own.
- Another driver can replace it if it passes the same contract tests.
