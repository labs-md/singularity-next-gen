# Singularity

**An Intent OS.** You state what you want and why. Singularity turns that intent into work done by people, agents and code, checks it, and keeps the proof.

The kernel knows nothing about any particular business or life. You shape it into a Business OS, a Personal OS or anything else by writing its userspace: your intents, your rules and the modules you need.

> **Status: design phase.** Nothing here is ready to run yet. We are building in the open. The plan lives in the issue tracker, starting from the [roadmap map](https://github.com/labs-md/singularity-next-gen/issues?q=label%3Awayfinder%3Amap).

## How it works

```
  you, your team, your agents
            │  commands: "send this quote", "reserve this date"
            ▼
  ┌───────────────────────── kernel ─────────────────────────┐
  │ intents → command intake → gate → modules decide → event log │
  │                                                 │        │
  │                          projections ◄──────────┤        │
  │                          subscriptions ◄────────┘        │
  └──────────────────────────────────────────────────────────┘
            │  state and context, pushed to whoever acts next
            ▼
  the next command
```

- **Intents** are the root. Each one records a goal, why it matters, how it is checked, who owns it and what evidence would change it. Every command names the intent it serves.
- **Commands** are requests to do something. The kernel checks who is acting, on whose behalf, and whether the facts the command relies on are still current.
- **The gate** holds any command that crosses a border: money, a message to the outside world, anything final. Only the person's own act clears it.
- **Modules decide.** They check a command against the current facts and record events. Business vocabulary lives here, never in the kernel.
- **The event log** is the source of truth. It is append-only. Everything else, such as the current state, numbers and context, is rebuilt from it.
- **Subscriptions** push the right context to whoever acts next: a person, an agent or code.

## Architecture

| Layer | What it holds |
|---|---|
| Interfaces | One interface (MCP, CLI and HTTP) used by every client: the app, messaging channels and any agent. |
| Kernel | Intents, command intake, the gate, the event log and its catalog, projections, subscriptions. No business words. |
| Standard modules | What almost every userspace needs: CRM, ERP, work and knowledge. They are replaceable. |
| Drivers | Worker harnesses, and connectors to outside services. |
| Userspace | Your intents, rules and modules. This is where a business or a person lives. |
| Verification | A simulator that runs the same kernel on a copy of the log, plus contract and parity checks. |

**Context runs through every layer.** It is not one more box in the stack. The context fabric gives each layer what it needs at the moment it needs it: a boot card when a person or an agent starts work, records for the modules, intents and rules for the kernel, what-if data for the simulator, context packs for workers, and pointers to files that live in outside systems. The kernel defines the context contract. Its default implementation is [UNVRS](https://github.com/labs-md/unvrs-next-gen), a separate project that is included here as a git submodule and can also be used on its own.

The full picture, with each part and how it connects, is in [docs/architecture.md](docs/architecture.md).

## Principles

1. **The experience comes first.** Every screen, message and command should feel fast, calm and obvious. Our bar is the best software we use every day.
2. **Intent is the root.** Anything that cannot name the intent it serves does not belong.
3. **Events are the truth.** State is derived from the log and can be rebuilt for any point in time.
4. **Facts carry versions.** Work built on a fact goes stale when the fact changes.
5. **Only a person's own act clears the gate.** The log records who acted and on whose behalf.
6. **No business words in the kernel.** Modules and drivers plug in.
7. **One interface.** Anything the app can do, an agent can do, with the same permissions.
8. **Simulator first.** Every change runs against simulated and replayed events before it touches real work.
9. **Manual first.** A person runs the loop by hand before any of it is automated.
10. **Minimal dependencies.** Each dependency has to earn its place.
11. **Self-hosted.** Your records, history and context stay on machines you control.

## Repository layout

The repository is a TypeScript monorepo. Packages arrive as the plan clears. The intended layout is described in [docs/architecture.md](docs/architecture.md#repository-layout).

## Contributing

We are not accepting pull requests yet. Issues are welcome: bug reports, questions and ideas. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Please report vulnerabilities privately. See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Made by [LABS](https://labs.gt) in Guatemala City.
