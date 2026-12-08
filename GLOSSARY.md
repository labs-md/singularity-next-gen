# Glossary

**Actor.** Whoever issues a command: a person, an agent or code.

**Attachment.** A reference from an item to a file stored elsewhere. Its address locates the file. Its SHA-256 digest lets a reader check the contents.

**Boot card.** What the context fabric delivers when a person or an agent starts work: who they are, who they act for, the space, the task and the rules.

**Capacity.** What the kernel knows about who and what can work, and when: people, agents, machines and equipment.

**Catalog.** The list of every event type, with its schema, version, producer, consumers and owner.

**Channel.** A place where people already communicate, such as a messaging app or a link, used as a way into the system.

**Command.** A request to do something. Commands can be refused. Only events change state.

**Connector.** A driver that translates between an outside service and events.

**Context fabric.** The part of the system that delivers the right context at the right time to every layer. Its contract is defined by the kernel. Its default driver is UNVRS.

**Contact.** The standard module for customer conversations on a channel. A handover tells the customer a person will follow up. Escalation routes a Work task to the designated role.

**Discussion.** The standard module for comments, mentions and attachments on an item. A mention directs a comment notification to a person or an agent who can read that item.

**Driver.** An implementation of a kernel contract that can be swapped, such as a worker harness, a connector or the context fabric.

**Evaluation evidence.** An external report identified by address and SHA-256 digest. A person can cite it to activate a task on a seat configured for report evidence.

**Event.** A fact that happened, recorded in the log. Events are never changed.

**Event log.** The append-only record of all events in a space. The source of truth.

**Gate.** The kernel part that holds a command crossing a border until the person's own act clears it.

**Intent.** What someone wants and why: goal, reason, how it is checked, owner, and what evidence would change it.

**Interface.** The one set of operations, exposed as MCP, CLI and HTTP, that every client uses.

**Module.** The code that decides commands for one area and records events. Business vocabulary lives in modules.

**Owner.** The person or people who set a space's intents and hold its final approvals.

**Delegation.** A person's grant that lets an agent, code or a connector act for them, inside a cap and inside the person's current roles.

**Mandate.** A standing approval a person signs for a seat: which border commands it may run without waiting, under which conditions and daily limits, until when. See [ADR-0015](docs/adr/0015-standing-mandates.md).

**Payment request.** An amount a party owes against a receivable, with the business's own reference. A payment connector can create a link to pay it; only a verified provider notification marks it paid. See [ADR-0016](docs/adr/0016-payment-requests-and-links.md).

**Playbook.** The knowledge pages and processes a contact center worker answers from.

**Principal.** The person on whose behalf an actor works.

**Project.** A group of tasks that serve one intent.

**Checklist.** An ordered list of steps an assignee can tick while doing a task.

**Page tree.** Knowledge pages arranged by parent. Readers browse the part of the tree they can read.

**Template page.** A Knowledge page used as the starting text for another page. The new page records which revision it copied.

**Page search.** A ranked lookup in the current titles and bodies of Knowledge pages the caller may read.

**Projection.** A view of state rebuilt from the event log.

**Quality hold.** A pause on a contact task that routes new conversations to a person when sampled grades exceed its allowed share of bad conversations. A person lifts the hold.

**Role.** A set of permissions and work, held by people. Agents, code and connectors act through delegations, never through roles of their own.

**Seat.** A position, such as a steward, that a person or an agent can hold. Its state belongs to the seat, not to whoever holds it.

**Shadow mode.** Running a task on real inputs without acting, to compare its results with what a person did.

**Simulator.** The kernel and modules running on a copy of the log, with replayed and invented events.

**Space.** One business, person or project, with its own intents, log and permissions.

**Standing mandate.** A person’s signed advance approval for a live seat. It names the intents, command types, input conditions, daily limits and expiry. Each release records the signed version.

**Steward.** A seat that holds an area, its intents, a budget and its channels, and turns intent into commands. A bot or a person can hold it.

**Subscription.** A standing request to be told when certain events happen. The kernel uses subscriptions to push context.

**Userspace.** The intents, rules and modules that shape Singularity for one space.

**Worker.** Whoever does a task: an agent, a person or code.
