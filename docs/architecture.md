# Architecture

This page describes the architecture. The kernel, the standard modules, the context driver, the simulator and the self-hosted service are implemented; the WhatsApp channel connector is implemented and the app is planned. Decisions behind it are recorded in [docs/adr](adr/). Terms are defined in the [glossary](../GLOSSARY.md).

An interactive diagram is in [architecture/system-map.html](architecture/system-map.html). GitHub shows it as source: download the file and open it in a browser.

## The loop

Singularity runs one loop. Commands flow down and events flow back up.

1. **A command arrives.** A person, an agent or code asks for something to be done, through the one interface. The command names the intent it serves.
2. **The kernel takes it in.** Command intake checks who is acting, on whose behalf, which intent the command serves, and that the facts it relies on are still at the version it saw.
3. **The gate holds what crosses a border.** Money, a message to the outside world and anything that cannot be undone wait for the person's own approval. Everything else passes straight through.
4. **A module decides.** The module that owns the command checks it against the current facts and records one or more events.
5. **The event log keeps them.** Events are appended and never changed. Each event records its type, version, actor, the person the actor works for, its intent and its data. Events are chained so that any alteration is detected.
6. **State and context are rebuilt.** Projections rebuild each module's views from the log. Subscriptions react to new events and push context to whoever acts next.
7. **The next command follows.** It may come from the same person, a steward agent, a worker or a connector.

Outside facts enter the same way. A connector translates a payment notification, a bank statement line or an incoming message into an event.

## Layers

### Interfaces

Every client uses the same interface: an MCP server, a CLI and an HTTP API over one set of operations.

- **The app**, for desktop and phone. Its home screen is built from the roles the person holds.
- **Channels**, such as messaging apps and links, for people who should not have to install anything.
- **Any agent.** An agent acting for a person holds that person's roles and permissions, except that it can never clear the gate. The log records it as the agent, acting on behalf of the person.

No action exists only behind a button. A parity check proves that the app, the MCP server and the CLI allow and refuse the same things.

### Direction

- **Stewards** are seats, not tools. A steward holds an area, the intents it serves, a budget and its channels. It turns intent into commands and never does the hands-on work itself. A bot or a person can hold the seat. The seat's state lives in the kernel, so a different bot can take it over.
- **Roles** carry permissions and work. Permissions attach to the role, not to the person, so a seat can pass between a person and an agent without losing its work.

### Kernel

The kernel has no business vocabulary.

| Part | Responsibility |
|---|---|
| Intents | Store intents and their versions. Refuse a command that names no intent. |
| Command intake | Check actor, principal, intent and fact versions. Route the command to its module. |
| Gate | Hold commands that cross a border until the person's own act clears them. |
| Event log | Append events, chain them so that any alteration is detected, enforce their schemas. |
| Event catalog | Describe every event type: schema, version, producer, consumers and owner. Generated from the TypeScript source. |
| Projections | Rebuild module state from the log, for any point in time. |
| Subscriptions | Deliver events to whoever needs them, and define the context contract. |
| Capacity | Know who and what can work, and when: people, agents, machines and equipment. |

### Context fabric

Context is not a layer. It runs through all of them. The kernel defines the context contract, and a driver implements it. The default driver is [UNVRS](https://github.com/labs-md/unvrs-next-gen), developed as its own project and included as a git submodule.

| Operation | What it does |
|---|---|
| Boot | When a person or agent starts work, deliver a card: who they are, who they act for, which space, which intent or task, and the rules. |
| Recall | Answer "what do I need for this?" with only what the caller may see, each item with its source and version. |
| Capture | Take results back in. Anything an agent writes stays a claim until a person accepts it. |
| Resolve | Turn a pointer into content through a connector, using credentials that stay outside the context fabric. |
| Push | When an event changes something, deliver the context to whoever acts next. |

The interface uses the context host in `packages/context` for boot and recall. The host reads kernel and module events, checks current access and delivers push cards through kernel subscription cursors.

### Modules

Modules are where business vocabulary lives. They decide commands and record events. They store nothing of their own: their tables are projections of the log.

- **Standard modules** ship with every userspace and can be replaced: CRM (people, organizations, conversations, deals), ERP (accounts, movements, receivables, payables, purchases), Work (tasks and assignments), Knowledge (pages and their history), Discussion (comments, mentions and attachments) and Contact (customer replies and handovers).
- **Userspace modules** belong to one business or person, for example the way a particular company turns an inquiry into a booking.

Modules share a small set of nouns: party, offer, agreement, job, resource, money and document.

### Drivers and connectors

- **Worker drivers** run agent harnesses behind one contract, so a better model or harness is a configuration change.
- **Connectors** translate between the outside world and events. Incoming facts become events. Approved commands go out.

We build what holds a business's own facts and work. We connect to what is a network, a bank, a tax authority, a commodity, or a craft tool.

### Workers

Work goes to whoever fits the task:

- **Agents**, external ones that people bring, or a built-in one that is always on.
- **People.** A person does a task because it is required (a body, a place, a license), because no agent does it well enough yet, or by choice.
- **Code**, for deterministic work such as computing prices or matching payments. Amounts never come from a model.

### Verification

- **The simulator** runs the same kernel and modules on a copy of the log. It replays past events, adds invented ones and tries what-if situations. Every change runs there first.
- **Shadow mode** runs a task on real inputs without acting, until its results match what a person would have done. Then the task is switched on, one at a time.
- **Checks** cover kernel rules, driver contracts and interface parity. Every fault the simulator finds becomes a permanent check.
- **Evaluations** measure how well agents read incoming messages, and how easily each role completes its core tasks: the person, the task, the context and a threshold. This is how the experience requirement in [decision 0012](adr/0012-the-experience-comes-first.md) is enforced.

## Spaces and userspaces

A space is one business, one person or one project. Each space has its own intents, log and permissions. The same kernel and standard modules serve every space.

A userspace can live in a private repository that tracks this one. Changes to the core flow from this repository into the private one, and core improvements made privately flow back here, without the private userspace ever being published.

## Repository layout

Planned. Packages are added as their decisions are made.

```
packages/
  kernel/        intents, command intake, gate, event log, catalog, projections, subscriptions
  context/       Singularity host for the UNVRS driver
  nouns/         shared business nouns
  modules/       standard modules: crm, erp, work, knowledge, discussion, contact
  workers/       harness contract and worker drivers
  connectors/    outside services
  interface/     one set of operations exposed as MCP, CLI and HTTP
  sim/           simulator and scenario library
  app/           desktop and phone app
vendor/
  unvrs/         context driver, as a git submodule
docs/
```

## Stack

- **Language:** TypeScript throughout, in one monorepo.
- **Deployment:** self-hosted. Development and the first deployments run on machines the owner controls, connected over a private network.
- **Infrastructure:** [Alchemy](https://alchemy.run), infrastructure as TypeScript.
- **App UI:** Vercel's AI SDK UI.
- **Dependencies:** minimal. Each one is justified in the pull request that adds it.

The runtime and the event store are open decisions in the roadmap.
