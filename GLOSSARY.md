# Glossary

**Actor.** Whoever issues a command: a person, an agent or code.

**Capacity.** What the kernel knows about who and what can work, and when: people, agents, machines and equipment.

**Catalog.** The list of every event type, with its schema, version, producer, consumers and owner.

**Command.** A request to do something. Commands can be refused. Only events change state.

**Connector.** A driver that translates between an outside service and events.

**Context fabric.** The part of the system that delivers the right context at the right time to every layer. Its contract is defined by the kernel. Its default driver is UNVRS.

**Driver.** An implementation of a kernel contract that can be swapped, such as a worker harness, a connector or the context fabric.

**Event.** A fact that happened, recorded in the log. Events are never changed.

**Event log.** The append-only record of all events in a space. The source of truth.

**Gate.** The kernel part that holds a command crossing a border until the person's own act clears it.

**Intent.** What someone wants and why: goal, reason, how it is checked, owner, and what evidence would change it.

**Module.** The code that decides commands for one area and records events. Business vocabulary lives in modules.

**Principal.** The person on whose behalf an actor works.

**Projection.** A view of state rebuilt from the event log.

**Role.** A set of permissions and work. Roles are held by people or agents.

**Shadow mode.** Running a task on real inputs without acting, to compare its results with what a person did.

**Simulator.** The kernel and modules running on a copy of the log, with replayed and invented events.

**Space.** One business, person or project, with its own intents, log and permissions.

**Steward.** A seat that holds an area, its intents, a budget and its channels, and turns intent into commands. A bot or a person can hold it.

**Userspace.** The intents, rules and modules that shape Singularity for one space.

**Worker.** Whoever does a task: an agent, a person or code.
