# Specification: the core and the simulator

Status: accepted for the first build. It settles the decisions on the [roadmap](https://github.com/labs-md/singularity-next-gen/issues/1) that the core depends on. Each section names the decision it settles. Connectors to outside services (messaging, payments, banks) and the app come after the core and are out of scope here.

## 1. Runtime, store and dependencies

*Settles: [Which runtime and event store does the first version use?](https://github.com/labs-md/singularity-next-gen/issues/3)*

- **Runtime:** Bun 1.3 or later. It runs TypeScript directly and includes SQLite, an HTTP server and a test runner, which keeps dependencies near zero.
- **Store:** one SQLite file per space, opened with `bun:sqlite` in WAL mode with `synchronous=FULL`, so a committed event survives a power loss. Backups use SQLite's `VACUUM INTO` to take a consistent live snapshot. The event log is a single append-only table. Projections are tables in the same file and can be dropped and rebuilt at any time.
- **Dependencies:** the kernel, the standard modules, the interface and the simulator have **no runtime dependencies** beyond Bun. Deployment tooling (Alchemy) lives in its own `deploy/` package and is never imported by the runtime. Development dependencies are TypeScript and Bun's types. Anything else needs a written reason in its pull request.
- **Layout:** Bun workspaces. `bun run verify` runs type checks, all tests, the simulator regression and the public-content check, and is the single gate for every change.

## 2. Events

*Settles: [What is in an event, and how are event types versioned?](https://github.com/labs-md/singularity-next-gen/issues/4)*

```ts
type Event = {
  space: string          // the space this log belongs to
  spaceId?: string       // stored random identifier, separate from the space name; on every new event
  seq: number            // position in the log, starting at 1, no gaps
  id: string             // unique id
  type: string           // "<noun>.<past-tense verb>", e.g. "quote.sent"
  v: number              // version of this event type's schema
  at: string             // ISO time from the space's clock (simulated in the simulator)
  stream: string         // the thing this event is about, e.g. "quote:Q-12"
  streamVersion: number  // 1, 2, 3 … per stream: the fact version
  actor: Actor           // who caused it
  principal: string | null // the person the actor worked for
  intent: { id: string; v: number } | null
  command: string | null // id of the command that produced it
  data: unknown          // validated against the catalog schema for (type, v)
  prev: string           // hash of the previous event ("" for seq 1)
  hash: string           // sha256 of the canonical JSON of every field above
}
type Actor = { kind: "person" | "agent" | "code" | "connector" | "kernel"; id: string }
```

Each space gets a random id at creation. Reopening the file keeps that id. An older space receives an id on first open after upgrade. Its existing events stay unchanged.

- **Naming:** event types are `<noun>.<past-tense verb>` in lower case. Command types are `<noun>.<imperative verb>`.
- **Versioning:** a change to an event's data shape creates a new version. Old events are never rewritten. The catalog holds an upcaster from each version to the next, and projections only see the latest version.
- **Integrity:** `prev` and `hash` chain every event. `verifyLog()` recomputes the chain and reports the first mismatch, so any alteration inside the log is detected. The chain has no outside anchor: someone who can rewrite the whole file can also recompute every hash. Backup writes a sha256 manifest beside the snapshot. Keep both in trusted storage. Restore checks the staged file against the manifest and verifies its event chain. The snapshot and any existing target must match the space identity in the separate local `identity.db`.
- **Time:** event times never go backwards. If the clock does, the event takes the time of the previous event. Reading through a time always returns a prefix of the log.
- **Facts carry versions:** `streamVersion` is the version of a fact. A command states the versions it relied on, and is refused if any of them has moved.

## 3. Commands, modules and projections

*Settles: [How does the kernel take in, check and route a command?](https://github.com/labs-md/singularity-next-gen/issues/5) and [How does a module declare its commands, events and projections?](https://github.com/labs-md/singularity-next-gen/issues/6)*

```ts
type Command = {
  id: string
  type: string                       // "quote.send"
  actor: Actor
  principal: string | null
  intent: { id: string } | null      // required for every command except administration and approval
  expects: Record<string, number>    // stream → streamVersion the issuer saw
  input: unknown
}
```

Command ids are unique per space, and clients must use unpredictable ids (for example random UUIDs), so no caller can claim an id that another caller will use. A retry with identical content returns the original decision and appends nothing; a retried held command reports where it stands now (still held, run after approval, or closed, including past its deadline). A decision that changed the space is final, including a refusal that closed a held command. A refusal that changed nothing is not stored, so a retry is decided again against the facts at that moment, and an unknown caller writes nothing. Different content with the same id is refused.

Several processes may submit commands to the same space. Intake takes the SQLite write lock before it checks a receipt or makes a decision. Events and the receipt commit together. While another writer holds the lock, readers see the last committed state. Intake retries after 10, 20, 40, 80 and 160 milliseconds, so a caller waits at most about a third of a second before `space_busy`. A caller that needs a synchronous answer can skip the waits (context capture does, and reports `space_busy` to its caller, who resends). There is no queue: while another process writes continuously, a caller can be refused repeatedly; resending the same command is always safe.

Other writes (subscribing, acknowledging a delivered event, bootstrap, direct appends) use SQLite's five-second wait and then throw a busy error. A caller that must not fail wraps such a write in `writeWhenFree`: it runs the write in one transaction, retries with backoff only while the lock is refused before any work runs, and gives up after its own time limit or when its stop signal fires. The self-hosted service does this when it subscribes and, without a time limit, for every acknowledgement, so another writer never stops it; stopping the service ends the wait, and an unacknowledged notification is delivered again after the restart.

- `space_busy` means this submission could not acquire the write lock. It wrote no events or receipt. The caller can resend the same command id and content. Once intake acquires the lock, it checks for a receipt and decides any new work with the current facts and time.

For commands recorded before retry receipts existed, the kernel compares the full request if the gate stored it. If the log lacks the full request, the kernel refuses the retry with `invalid_input` and appends nothing.

**Intake** checks, in order, and refuses with a typed reason on the first failure:

1. The actor exists and is active.
2. If the actor is an agent, it holds a delegation from the principal, and the command type is within both the principal's roles and the agent's own cap.
3. If the actor is a person, the command type is within their roles.
4. The intent exists and is active, unless the command is kernel administration or approval.
5. Every stream in `expects` is still at that version.
6. The module that owns the command type exists.

Seat restrictions return `task_restricted` when a worker tries to perform a task reserved for a person or another holder. Like other refusals that change nothing, it is not stored, so a retry of the same command id after the task goes live is decided again under the new mode. A premature switch to live returns `insufficient_evidence`.

Then the module **decides**:

```ts
defineModule({
  name: "quotes",
  events:   { "quote.sent": { v: 1, schema: {...} } },
  commands: {
    "quote.send": {
      schema: {...},
      border: true,                       // or (state, cmd) => boolean
      decide: (state, cmd, { now }) => Decision,   // pure: returns events or a refusal
    },
  },
  projections: { quotes: { init, apply } }, // pure reducers over events
})
```

- `decide` is pure. It reads projection state and returns events or a refusal. It never writes.
- `decide` also receives `now`: the time the resulting events will carry (the space's clock, never earlier than the last event). The kernel reads the time once per write, so a decision and every event it appends carry exactly the same time; approval deadlines and seat budget days use the same time. For a held command it is the time of release, so a time rule (for example "attendance only after the session starts") is checked when the command actually runs. Modules never read the wall clock themselves, so simulated time and replays stay exact.
- Intake runs `decide` before the border rule. A refusal appends nothing. Only a successful decision can be held for approval. The gate discards the proposed events and decides again at approval time.
- The kernel appends the events atomically with their stream versions. A conflicting concurrent append is refused, never merged.
- **Projections** are pure reducers. The kernel can rebuild any projection from the log, as of any `seq` or time.
- **Subscriptions** are durable cursors over the log, filtered by event type. A subscriber receives every matching event at least once, in order.
- **Schemas** use a small built-in validator for JSON shapes (objects, strings, numbers, booleans, enums, arrays, optional fields). The catalog is generated from module declarations.

### Standard module rules

- Contact receives channel messages for CRM conversations. Its seat policy names a playbook, a handover role, a request threshold and a quiet period. Replies cross the gate. An answer cites readable current playbook revisions. A handover reply precedes escalation. Work projects the routed task and Discussion links it to the conversation. The report sums time customers spent waiting in the open queue.

- A deal opens as a lead, then moves to qualified, proposal and won. A proposal may return to qualified. Any open deal may be lost. Won and lost are final.
- Any movement out of a cash account crosses a border and waits for a person's approval, including a move into another cash account, because an account's kind is chosen by whoever opens it. A purchase requires a short printable reference to an external file and its SHA-256 digest. The log stores no file contents.
- Only the assignee can confirm, reject, start or complete an assignment. Cancelling is a management action.
- Owners can read every page. Other readers need read permission and a role the page is shared with.
- A page can have one parent. Supply `parent` on `page.create` or change it with `page.move`. Omit the parent on a move to return to the root. Moves record events and reject missing parents and cycles. Placing a page, by `page.move`, by `page.create` with a parent or by `page.fromtemplate` with a parent, requires read access to the page and to its new parent; a missing page, a page the caller cannot read and a cycle all get the same refusal, so placing pages reveals nothing about pages the caller cannot see.
- `page.browse({ parent? })` lists readable children. At the root it also shows readable pages whose parent is hidden. Read roles belong to each page. Reading a page hides links, parent and template references the caller cannot follow.
- `page.fromtemplate({ id, template, readRoles, parent? })` copies the title and body of a readable page into a new page. It records the template id and the stream version of the copied content revision. Later edits to either page are independent.
- `page.search({ query })` searches the current titles and bodies of readable pages in one snapshot. Each distinct query term scores twice for a title match and once for a body match, ignoring case; a term matches anywhere inside a word, so a short term matches many pages. Results sort by descending score, then page id. Each hit includes the title and a short preview of the body around the first match. A query without letters or digits returns no hits.
- Discussion addresses an item by its kind and id, such as `task:setup` or `page:guide`. Each kind supplies a current read check. Missing and unreadable items give the same response. Tasks require `work.tasks`. Pages use the same check as `page.read`, including the page's roles.
- `comment.add`, `comment.edit`, `comment.remove` and `attachment.add` require their command permission and access to the item. Comment and attachment ids belong to the item. Comment text must contain a nonblank character and fit in 16,384 UTF-16 code units. Only the original actor working for the same principal can edit a comment. The author can remove it. A reader with `comment.moderate` can use that command to remove any comment, even after the author leaves. A caller with both removal permissions can also moderate through `comment.remove`. The removal event records the actor, principal and whether they moderated. Removal hides every revision from the thread and reserves the id. The events remain in the log.
- With `discussion.read` and access to the item, a caller can read its comments, revision history and attachments. An attachment stores an absolute HTTPS URL of at most 2,048 printable ASCII characters, without spaces, backslashes or credentials, and a lowercase SHA-256 digest. A client checks the bytes it retrieves against this digest.
- Attachment addresses exclude localhost and its subdomains, loopback, link-local and private IP ranges, multicast, broadcast and reserved IPv4 ranges, and IPv6 forms that can embed an IPv4 address (IPv4-compatible, IPv4-translated, NAT64 and 6to4). The check covers IPv4, IPv6, mapped IPv4 and alternate numeric IPv4 spellings. DNS names that resolve to private addresses are outside this check until a fetcher exists to check the resolved address at connection time.
- The original actor, acting for the same principal, can use `attachment.remove({ item, id, reason })` with its command permission. A moderator can use `comment.moderate({ item, id, kind: "attachment", reason })`. Both require access to the item and a nonblank reason. Removal hides the attachment from thread reads and reserves its id. The removal event records the actor, principal, reason and whether they moderated. Only the original addition carries the address; callers with `kernel.events` and backups still see it, so rotate any token a removed address exposed.
- Each revision records the mention ids as written. Each recipient gets one mention event per comment, regardless of identity or access. Dropping and re-adding a mention across edits produces no further notice. The event contains the item, comment and recipient.
- Push delivers new notices to connected subscribers. After a disconnect, `discussion.mentions({})` lists unread notices as `{ notice, item, id }`. Push leaves a notice unread. Pass that entry to `mention.read` to acknowledge it with the command permission. Acknowledgement belongs to the recipient and their acting principal.
- Both delivery paths require a visible comment and check item access and `discussion.read` at the mention sequence and at delivery. Each item kind must support both checks. An agent must qualify under the same principal at both times. Self-mentions produce no card.

### ERP payment requests

Set the space currency once with `currency.set` under an active accounting intent. Existing books keep their integer
balances. Set their currency before opening the first payment request. `payment.request` names a new id, an existing
party, an amount in positive integer minor units, a receivable account and a business reference. Opening a request
takes no approval and posts no movement.

A delegated connector creates a checkout for an open request. `payment.linked` records the request id and customer URL.
The contact worker submits `{checkout}` in a covered `contact.reply`. The module resolves the URL at decision time.
`erp.openrequests` shows outstanding amounts and links. Grant this customer-data view only to seats that need it.

Only a delegated connector can issue `payment.receive`. The driver verifies the provider notification first.
The module keys receipts by connector identity and provider payment id. It also remembers delivery ids.
A successful notification in the space currency, up to the remaining request and receivable balance, records
`payment.received` and posts a debit to `clearing:<connector id>` and credit to the receivable in one decision.
The first mismatch records `payment.unmatched` and routes a reconciliation task to the owner role in that decision.
A failed intent records `payment.failed` even when its request cannot be identified. A decline alone creates no
owner task. Later contradictory deliveries stay in the payment history under one review task per provider payment id.
The `erp.received` view includes all three outcomes.

## 4. Identity, roles, intents and the gate

*Settles: [How is a person's own approval proven at the gate?](https://github.com/labs-md/singularity-next-gen/issues/7)*

- **Identities** (people, agents, code, connectors), **roles**, **delegations** and **intents** are kernel streams, written through kernel commands and recorded as events.
- **Authority comes from people.** Only a person acts on their own authority. Agents, code and connectors always act for a person, through a delegation from that person, and only inside both the delegation's cap and the person's current roles. A delegation stops counting when either side is deactivated.
- **Only the principal delegates.** A person, acting in person, can grant or revoke delegations of their own authority, never someone else's, and never beyond their own roles. An agent can never manage delegations, including its own.
- **Owners.** A new space is set up once, on an empty log, with its first person holding the `owner` role, which permits every command type (`*`). Only a person can hold a role that permits everything. Setting a role to permit everything is refused while any non-person holds it.
- **Ownership is protected.** Only an owner, acting in person, can change anything that creates, removes or reshapes an owner: a role that permits everything, assigning roles to an owner or assigning such a role, and deactivating an owner. A space always keeps at least one active owner: any change that would leave none is refused.
- **Approval keys are personal.** Only a person, acting in person, can register an approval key, and only for themselves, because a key lets its holder approve as that person. Registration refuses a public key already held by another identity. A person can revoke their own device in person with `identity.revokekey`. The gate checks the current keys even for commands held before revocation.
- **Intents** have goal, why, how it is checked, owner and what would change it. `intent.set`, `intent.changed` and `intent.retired` give direction a history.
- **Border-crossing commands** without a covering mandate normally wait for a person. For a hold, the kernel records `gate.held` with the command and the stream versions it relied on, and returns `held`. A hold stops appearing in the waiting list at its approval deadline. Reading the list appends nothing.
- **Approval** is a kernel command, `gate.approve`, that only a person can issue, carrying an **approval proof**: a signature over the SHA-256 digest of canonical JSON `{ spaceId, command }` made with a key registered to that person's device. The approval carries the held command's intent automatically. It needs no intent of its own. Agents have no approval keys. In the first version the key is an Ed25519 key pair held by the person's client. A passkey can replace it later behind the same check.
- On approval the kernel re-runs intake and `decide` against the current facts. If a fact moved since the command was held, the approval fails and the command must be prepared again.
- Every event records both the actor and the principal.

### Agent reads of one item

A module query may declare a subject as a command type, a literal input path and the requested item's string ID.
The command and path identify what the ID means. The interface validates the query input and checks authority in
the same read transaction as the projection. An agent needs the query permission plus a current mandate signed by
its acting principal for a live task on its own seat. A positive-count grant for the declared command must constrain
the declared path to that exact ID by equality. An unrestricted grant or a matching value on another path gives no
read authority. The signer must still hold approval and command authority, the signing key and delegation must still
be current, and at least one mandate intent must be active.

A worker supplies its proposal's case ID, so it cannot establish its own read authority with a task reference.
The signed scope lasts until expiry, revocation, replacement or loss of the authority above. Closing a proposal
or completing a turn leaves that scope in place. Other command fields and daily spending limits constrain execution.
Reads spend no budget. A missing scope returns `task_restricted` before looking up the item.
People keep role-based reads. Queries without a subject and non-agent connector reads retain their permission checks.

### Standing mandates

A person submits `mandate.grant` with a mandate, device and standard base64 Ed25519 signature. Sign the SHA-256 digest of canonical JSON `{type:"mandate.grant", spaceId, signer, device, mandate}`. The mandate contains its id, version, seat, intents, grants and a future ISO UTC expiry. Each grant names one bound command type, conditions, a daily count and an optional sum with a path and maximum. A type appears once per version. Only the original signer may replace it. Any person whose roles permit `mandate.revoke` may revoke it, because revoking only removes authority. Versions start at one and advance by one, including after revocation. Revoke with the id and current version. Management needs the permission of the same name and an active intent.

At grant the signer must be able to approve and delegate every granted command to the seat holder. The kernel checks approval authority again at use. A new delegation, even to the same holder, requires a fresh version. Revoking the signing device ends coverage. The command must serve an active intent named by both seat and mandate. The signer must be its principal. Only live agent tasks qualify. Normal permissions, module decisions, stream claims, deadlines and seat budgets still apply. An expiry is exclusive. A later grant never releases an existing hold.

All conditions must match. A path lists literal object keys. An empty path selects the whole input. A missing key fails. `eq` compares JSON values. `lte` and `gte` compare numbers without conversion. Limits and summed inputs are nonnegative safe integers. Reaching a limit exactly is allowed. A zero count allows no release. Limits apply per mandate id, command type and UTC day, shared across its versions and intents: signing a new version the same day counts what earlier versions already used. If several mandates cover a command, use the earliest recorded current grant with room.

The first event of a covered execution is `gate.released`. It records the id, version, complete command and amount charged. It commits with the effects, seat usage and retry receipt. Refusals, holds and retries spend nothing. The UTC day comes from the decision time. Read `mandate.usage` with the permission of the same name for today's count, sum and limits of each mandate's current version, and whether it is revoked.

### Work module

A project groups tasks under one intent. A task can name one project at creation.
`task.move` takes an existing task id and a destination project id (`project`). It records a `task.moved` event
whether the task is joining its first project or moving between projects. The command, task and project
must share an intent. Done and cancelled tasks cannot move.
A task may have a planned start and a due time in UTC. The start may equal or precede the due time.
`task.schedule` updates only the times supplied, clears the times listed in `clear`, and validates the resulting pair. It must serve the task's intent. A change that leaves the schedule as it was, or that both sets and clears a time, is refused. `task.move` into the project the task is already in is refused.
Done and cancelled tasks cannot be rescheduled.

A checklist names distinct steps in order. Only the assignee of a started assignment can tick its steps.
Completion records the steps that assignee checked, in checklist order, alongside their proof.

Each Work view requires the permission of the same name. `work.mine` lists unfinished tasks with a current
assignment to the caller, earliest due first and undated last. `work.project` groups a project's tasks by status.
Proof makes a task done. A started assignment makes it in progress. A task with a cancelled assignment
and no current assignments is cancelled. Other tasks are open.
For a task with a checklist, the project view shows `stepsDone` alongside the total `steps`.
It counts distinct steps ticked on started assignments while work is underway. Once the task is done,
it counts distinct steps recorded by completed assignments.
`work.overdue` lists open and in-progress tasks due before the space clock.
`work.duesoon` lists those due from now through seven days ahead, inclusive.
`work.mine` returns the caller's own tasks in full. `work.project`, `work.overdue` and `work.duesoon` cover other
people's work, so they return a summary of each task (id, status, intent, project, schedule and the number of
checklist steps); its definition of done, proof and checklist steps still require `work.tasks`.

## 5. The interface

- One table of **operations**: every command type, every projection query, the gate operations and the simulator operations, each with an input schema, an output schema and a permission rule.
- Exposed three ways from that table, with no hand-written per-client code: a **CLI** (`sng`), an **HTTP** API (JSON over `Bun.serve`) and an **MCP** server over stdio (JSON-RPC, implemented in-house).
- A **parity test** runs the same scripted session through all three and compares results, including refusals.

### Caller authentication

HTTP accepts a bearer token for one active identity. A non-person's token also names the person they act for. That delegation must still be active. Each operation checks current permissions. The CLI and MCP over stdio trust the local process configuration on the person's own machine.

A person with the corresponding command permission can issue or revoke a credential for themselves or a current delegate acting for them. An owner can revoke any credential. Each credential has a unique id and can have a UTC expiry. The kernel returns the random bearer secret once. Only its SHA-256 digest is recorded with the credential in the issue event. Authentication compares digests in constant time. A revocation event invalidates the credential. A delegate's credential is tied to the exact delegation it was issued under: if that delegation is revoked, the credential stops working for good, even if the delegation is granted again. The person who issued a delegate's credential can always revoke it. Any new grant of a delegation, even with the same or a wider cap, ends the credentials issued under the previous grant; the delegate needs a new credential.

HTTP checks the socket address rate limit, authenticates, then checks the token rate limit before routing. Each server process allows 600 requests per address and 120 per token per minute. Requests over either limit receive JSON 429. Within the address limit, GET `/health` returns 204 with an empty body and needs no credential. All other unauthenticated requests receive JSON 401. Authenticated operation requests have a 64 KiB body limit and receive JSON 413 if they exceed it. Run remote clients through a trusted TLS proxy on a private network. The address limit applies to the proxy's socket address.

## 6. Context contract

*Settles: [What exactly is the context contract between the kernel and the context fabric?](https://github.com/labs-md/singularity-next-gen/issues/8)*

```ts
interface ContextDriver {
  boot(who: Actor, principal: string | null, task?: string): Promise<BootCard>
  recall(who: Actor, query: string, limit?: number): Promise<Item[]>   // permission-filtered, each with source and version
  capture(who: Actor, item: Claim): Promise<string>                     // stays a claim until a person accepts it
  resolve(who: Actor, pointer: Pointer): Promise<Content>
  push(subscription: PushSpec, deliver: (card: Card) => void): Unsubscribe
}
```

- Knowledge pages live in the **Knowledge module** as events, so they have history and permissions like everything else. The context fabric indexes them, together with the rest of the log; it does not own them.
- Page-only search is a Knowledge query with the same permission as `page.read`. Context recall searches across sources and requires its own permission.
- A shared **contract test suite** checks any driver. UNVRS publishes it next to the default driver, and Singularity runs it against whatever driver a space uses. The suite is itself tested: deliberately broken drivers must fail it.
- An agent's reach in the context fabric is the same as everywhere else: its delegation cap and its principal's current roles. Permissions are checked on every call and on every push delivery.
- The shared operations table exposes `context.boot({ task? })` and `context.recall({ query, limit? })`. Each requires its named permission. The interface takes the actor and principal from the authenticated caller.
- A context host serves one space. Active intents require `intent.read` and contribute their goal and reason to boot. Pages use the same checks as `page.read`. Tasks and their proof require `work.tasks`. Each result identifies its source and version.
- Capture requires the `claim.record` permission. A host that binds its callers to an intent records their claims only under that intent; through an interface without such a binding, a claim names its intent like any other command and intake checks it. The Knowledge module records `claim.recorded`. Reading a claim requires `claim.read`. Claims keep their status when recalled and never appear in boot.
- Resolvers are supplied by the host, keyed by pointer scheme. A page pointer uses the `page` scheme and the current stream version. Resolver credentials stay outside the space.
- Push starts at the current log head. The host polls a kernel subscription and acknowledges each matching event after the driver finishes delivery. Unsubscribing releases the cursor.
- Retrieved text is data. It is never treated as an instruction, and it is fenced whenever it is placed in a model prompt.

## 7. Userspaces

*Settles: [How does a userspace plug in, and how does it stay in sync with the core?](https://github.com/labs-md/singularity-next-gen/issues/9)*

- A userspace is a folder with a `space.ts` that names its modules, roles, initial intents and settings. The kernel loads it at start.
- Public examples live in `examples/`. Private userspaces live in private repositories that track this one as an upstream remote; core changes made there are sent back as core-only commits. Nothing in the core may import from a userspace.

## 8. The simulator

*Settles: [What does a simulator scenario look like?](https://github.com/labs-md/singularity-next-gen/issues/10)*

The detailed design is in the [simulator specification](simulator.md).

The simulator is a testbench for a whole business. Singularity plus one userspace is the system under test. The simulator plays everything around it: customers, staff, suppliers, the bank, the clock, and agents that misbehave.

**Principles**

1. **Black box.** The simulator drives the system only through the one interface. It never imports module internals.
2. **Everything from a seed.** The same seed, world, scenarios and build produce the same trace, byte for byte.
3. **An independent reference.** Each world carries its own model of what the business should do. A scoreboard compares the system with it.
4. **A checker is tested before it is trusted.** Every invariant ships with a trace that breaks it.
5. **Messages declare their values.** Simulated messages carry structured values next to their text, so checks never have to parse prose.

**Parts**

| Part | What it is |
|---|---|
| Clock | Virtual time. A month of business runs in seconds. The kernel takes its time from it. |
| Random source | One seeded generator, split into independent streams per actor. |
| World | A business's environment, as code: populations of actors, demand over time, prices and rules of the reference model, fault rates. |
| Actor | A behavior that drives the system the way a real party would: customers, staff, the owner, suppliers, the bank, agents. Actors are state machines with probabilities and delays. |
| Scenario | A directed situation: setup, scripted steps and expected outcomes. Also the unit of a regression. |
| Population run | Constrained-random activity from the world's populations over a period of simulated time. |
| Fault injection | The world misbehaves on purpose: duplicated or late messages, payments with the wrong reference, facts that change mid-way, workers that answer wrong or not at all, an agent that tries to approve. |
| Trace | Every interaction and every event on one time axis. The waveform of a run. |
| Invariants | Properties checked over every trace, for example "no date is promised twice", "no border command executes without a person's approval", "every event names its intent". |
| Coverage | Named situations a run actually exercised, so gaps are visible. |
| Measurements | Business numbers computed from the outside: response times, conversion, the owner's attention, money owed. |
| Report | Pass or fail, findings, coverage and measurements, as JSON and as readable text. |

**Modes**

- `sim run <scenario>`: one scenario, one seed.
- `sim regress`: every scenario, many seeds, one verdict. Part of `bun run verify`.
- `sim population --days N`: random activity over simulated time, with measurements.
- `sim replay <space>`: feed a space's real log through the current build and compare projections.
- `sim whatif <space> --at <time> --change <file>`: fork a space's log at a point in time, apply a change, run forward and compare.
- `sim compare A B --seeds N`: test a hypothesis. Run two configurations over the same seeds and report the difference in each measurement with a confidence interval.

**Fidelity.** The first version runs scripted actors and scripted workers (exact repeats, fast). A model-driven worker or customer can be plugged in later through the same actor and worker contracts.

**Scenario format** (TypeScript, so scenarios are typed and refactorable):

```ts
scenario("a quote goes stale when the date changes", {
  world: "event-services",
  seed: 7,
  steps: [
    customer("ana").asks({ date: "2027-02-14", guests: 80 }),
    agent("sales").prepares("quote.send"),
    customer("ana").changes({ date: "2027-02-21" }),
    owner().approves("quote.send"),
  ],
  expect: [refused("quote.send", "stale"), invariant("no-stale-quote-sent")],
})
```

## 9. Shadow mode, seats and workers

*Settles: [How does shadow mode work, and when is a task switched on?](https://github.com/labs-md/singularity-next-gen/issues/11)*

- A **seat** (for example a steward) is a kernel stream: area, intents, budget, holder (person or agent) and the task types it handles, each with a mode: `manual`, `shadow` or `live`.
- A seat may set `uncovered` to `refuse`. A live worker then receives `outside_mandate` for an uncovered border. The default is `hold`. People keep the ordinary gate path.
- A seat may set `activation` to `report`. A person activates a shadow task by supplying a report with an external address and a lowercase SHA-256 digest. The activation records both. The person assesses the report. The kernel validates the reference without fetching it. Older seats and seats with `activation: "shadow"` require shadow evidence.
- The budget is a nonnegative whole number shared by all tasks on a seat per UTC calendar day. Zero allows no worker activity. Each `shadow.proposed` or executed live worker command (`seat.used`) costs one unit. Holds reserve nothing. Intake checks again at approval. A spent budget returns `budget_exhausted`. People, refused commands and retries of completed commands spend nothing. `seat.usage` shows each seat’s ID, UTC date, usage and budget. Older fractional budgets allow only whole units.
- A **worker** implements one contract: given a task and its boot card, propose commands. Scripted workers come first. Model-driven workers plug in through the same contract.
- A module can declare a command `seatless: true`. Seat creation refuses it as a task or alternative with `invalid_input`. Intake skips seat bindings and stream claims for that command, including historical bindings. Role, delegation and approval checks still apply. A seatless command cannot also be a border: it would run outside the seat's mandate, so the module fails to load.
- People can perform a task in any mode. In manual or shadow mode, only people may perform it. The shadow holder may submit proposals. An agent may perform a bound task directly only when it is the live holder for every seat binding that type. Live commands still go through the gate.
- A task may list exact module stream names in `streams` and literal, case-sensitive prefixes in `streamPrefixes`. A prefix ends in a colon after a nonblank name. For example, `movement:` covers every stream starting with `movement:`, including future streams. Creation refuses overlapping claims within or across seats and claims on reserved kernel streams. A claim restricts who may cause module writes. It grants no command permission or right to emit another module’s events. Intake checks the complete batch of proposed writes before a hold or execution, including on approval. For each task owning a stream, a non-person writer must be its live holder acting through a bound command type. This also applies to commands submitted in response to events. People can write owned streams in every mode.
- A prefix can block agent routes for other commands that write any stream under it. A person can issue `seat.narrow` with `id`, `task`, and the complete remaining `streams` and `streamPrefixes`. Both lists are required. Empty lists release all claims. Each remaining claim must fit inside a current claim. The same naming and overlap rules apply as at creation. The kernel records `seat.narrowed`. Another task may claim the released streams. Bindings, open cases, evidence and usage carry forward. Pending commands use the claims in force at approval. A claim change never executes a pending command.
- A task may list other module command types in `alternatives`. Each binds to the same task and holder. A type can belong to only one task per holder. The worker may set the proposal's command type and ISO UTC approval deadline (`expiresAt`). Its task reference still names the original task. Choosing another allowed type for the personal action records a mismatch. Case IDs, budget and promotion evidence are shared across these choices.
- Each recorded `shadow.proposed` opens one case for that seat and task. It executes nothing. A case ID identifies one proposal and cannot be reused by the worker. A successful command by the proposal's human principal closes the case when it carries the same seat, task type, case ID and intent version. The kernel records `shadow.compared` with differences in command type, input, expected versions and expiry. Compare deadlines if the worker's proposal would have been held or the person's command ran on approval. If an older proposal lacks a hold decision, use its recorded border flag. A held command closes the case only on approved execution. An action without the reference leaves the case open. The principal can instead issue `seat.close` with a reason, recording `shadow.closed` without executing the task.
- The evidence window begins at seat creation. A person can issue `seat.shadow` from any mode, including shadow itself. The resulting `seat.shadowed` starts a fresh window for that task. A person changing or retiring any intent on the seat restarts the agreement count for all its tasks (an agent's edit never does): earlier cases stay in the log and cannot supply new matches. An intent change never clears a wrong border proposal; only a person's `seat.shadow` does.
- Only a person can switch a shadow task to live. Count every proposal in the current window (default minimum 20). Divide exact matches by that count (default minimum 95 %). Open, explicitly closed and mismatched cases contribute zero matches. A proposal counts as a border if the primary route or any allowed alternative can require approval, including routes the worker did not choose. A task with a conditional border requires full agreement even on inputs that run immediately. A lower agreement threshold cannot waive this rule. A route with unknown approval behavior counts as capable of requiring approval. If the module refuses a proposal, the kernel records the refusal. The case earns no match even if the same input later succeeds. On a task with only non-border routes, this counts against ordinary agreement. A mismatch on an approved personal action also counts as a wrong border proposal and blocks promotion until a person starts a fresh shadow window. Every border proposal since the last `seat.shadow` (or the seat's creation) must have a matching executed action, regardless of the agreement threshold and of intent changes.

## 10. How we know the core works

*Settles: [How will we know the first version works?](https://github.com/labs-md/singularity-next-gen/issues/19), for the core.*

The core is done when, in a clean clone, `bun install && bun run verify` passes, and that run shows:

1. Every kernel rule in sections 2 to 4 has tests, including a tampered log that `verifyLog()` catches.
2. The interface parity test passes for every operation.
3. Release acceptance runs both example worlds for 30 and 90 days on each of at least 100 seeds. Every run must satisfy its invariants. Each quarter must reach every declared milestone. For rentals this includes inquiry, quote, approval, deposit, booking, completed preparation and purchase. The first month must reach inquiry, quote and approval. The studio requires its full flow in both periods.
4. Every fault in the fault list is injected by at least one scenario and handled without breaking an invariant.
5. Replay, what-if and compare each run on the example and produce a report.
6. A task moves from shadow to live in a scenario, and a premature switch is refused.
7. The context contract tests pass against the UNVRS driver.

The measures for a month of real use (the owner's minutes per week, tasks done without help, gate bypasses, unexplained events) are computed by the same measurement code, so they work in simulation before they are needed for real.
