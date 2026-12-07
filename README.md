# Singularity

**An Intent OS.** *Singularity is a working name.*

 You state what you want and why. Singularity turns that intent into work done by people, agents and code, checks it, and keeps the proof.

The kernel knows nothing about any particular business or life. You shape it into a Business OS, a Personal OS or anything else by writing its userspace: your intents, your rules and the modules you need.

> **Status: in active development.** What runs today: the kernel (intents, command intake, the gate, the event log), the standard modules, the simulator with two example businesses, the self-hosted service, and `bun run acceptance`, which checks all of it from a clean clone. What does not exist yet: the app, and connectors to outside services such as messaging, payments and banks. Nothing here is ready to run a real business. We are building in the open, and the plan lives in the issue tracker, starting from the [roadmap](https://github.com/labs-md/singularity-next-gen/issues?q=label%3Awayfinder%3Amap).

## An example

- **Intent:** answer every customer inquiry within an hour, because slow replies lose bookings.
- **Command:** an agent prepares a quote and asks to send it.
- **Gate:** sending a price to a customer crosses a border, so it waits until you approve it on your phone.
- **Event:** `quote.sent` is recorded with the intent, the agent and the person it acted for. The next steps, and your numbers, are rebuilt from there.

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

## Planned architecture

A summary. The full description is in [docs/architecture.md](docs/architecture.md).

| Layer | What it holds |
|---|---|
| Interfaces | One interface (MCP, CLI and HTTP) used by every client: the app, messaging channels and any agent. |
| Direction | Stewards that turn intent into commands for one area each, and the roles that carry permissions. |
| Kernel | Intents, command intake, the gate, the event log and its catalog, projections, subscriptions. No business words. |
| Modules | Where business vocabulary lives. Standard modules (CRM, ERP, work, knowledge and discussion) ship with every userspace and are replaceable. |
| Drivers | Worker harnesses, and connectors to outside services. |
| Workers | Whoever does a task: agents, people or code. |
| Userspace | Your intents, rules and modules. This is where a business or a person lives. |
| Verification | A simulator that runs the same kernel on a copy of the log, plus contract and parity checks. |

**Context runs through every layer.** It is not one more box in the stack. The context fabric gives each layer what it needs at the moment it needs it: a boot card when a person or an agent starts work, records for the modules, intents and rules for the kernel, what-if data for the simulator, context packs for workers, and pointers to files that live in outside systems. The kernel defines the context contract. Its default implementation is [UNVRS](https://github.com/labs-md/unvrs-next-gen), a separate project that is included here as a git submodule and can also be used on its own.

## Principles

1. **The experience comes first.** It is a requirement, not a finish. Each role's core tasks are measured for time and errors, and a change that makes one harder does not ship.
2. **Intent is the root.** Anything that cannot name the intent it serves does not belong.
3. **Events are the truth.** State is derived from the log and can be rebuilt for any point in time.
4. **Facts carry versions.** Work built on a fact goes stale when the fact changes.
5. **Only a person's own act clears the gate.** The log records who acted and on whose behalf.
6. **No business words in the kernel.** Modules and drivers plug in.
7. **One interface.** Anything the app can do, an agent can do, with the same permissions, except clearing the gate.
8. **Simulator first.** Every change runs against simulated and replayed events before it touches real work.
9. **Manual first.** A person runs the loop by hand before any of it is automated.
10. **Minimal dependencies.** Each dependency has to earn its place.
11. **Self-hosted.** Your records, history and context stay on machines you control.

## Repository layout

The repository is a TypeScript monorepo. Packages arrive as the plan clears. The intended layout is described in [docs/architecture.md](docs/architecture.md#repository-layout).

## Development

Install Bun 1.3 or later. This repository pins Bun 1.4.5. From the repository root, run:

```sh
bun install
bun run verify
```

Verification type-checks the workspaces, runs their tests and checks tracked files for private content. Run `bun run typecheck` or `bun run test` to run either check on its own.

The fast regression in verification runs every event-services and personal-training scenario with seeds 1 through 10.
Run the full regression and a month of population activity with:

```sh
bun packages/sim/cli.ts regress --world event-services --seeds 100
bun packages/sim/cli.ts population --world event-services --days 30 --seed 3
```

Each mode writes JSON and text reports under `sim-output/<mode>/`. Use `--out DIR` to choose another directory.
Population runs also save the trace. Households draw weekly from monthly inquiry demand. Duplicate
messages, delayed approvals and silent workers occur at the rates in the world definition.
At the end of the requested period the simulator stops processing arrivals and checks the final state.

Simulated spaces run in memory. Use `--space FILE` with a single scenario or population
to save a database and its projections for inspection. Use a new filename. Replay and what-if read a
saved space through a single copy and never write to the source or its side files.

Each world can supply a `measurements.count(lines)` function that returns named counts or totals.
List its count names in `defineMeasurements(countNames, count, ratios)` to check each numerator and denominator name against those totals. A count that
reuses a built-in name, or a rate that names a missing count, is refused when the world loads. Regression adds
the observed totals before dividing. A zero denominator gives an undefined rate.

Event-services measures minutes to the first sent quote. Replies timestamped before their inquiry,
or recorded with no earlier inquiry, count as invalid responses and are excluded from the average. Conversion counts distinct inquiries
with confirmed bookings. The booking invariants require a matched deposit for each confirmation.
Owed and overdue amounts sum outstanding debt per receivable. Credit balances appear separately
as overpayments. An invoice becomes overdue after its UTC service day. Money is in minor units.

Owner attention estimates one minute per personal approval attempt and two per other personal
command. Commands in an actor's one-time `setup` count toward setup minutes. Weekly attention
divides operating minutes by elapsed simulated weeks, using only runs of at least seven simulated days; a shorter
run reports no weekly figure, and pooled reports leave short runs out of it while their raw totals still count. Regression reports include a note when this happens. Waiting holds count unresolved requests
whose approval deadlines have yet to pass.

### Release acceptance

From a clean recursive clone, run `bun install && bun run acceptance`. The command runs verification,
30 and 90 simulated days in both worlds for seeds 1 through 100, directed fault scenarios, replay, what-if,
paired comparison, shadow activation, the context contract and the deployment proof.
Each listed fault needs a matching scenario and an observed cover point for that fault.
The deployment proof records a skip reason if a required executable is missing.

Read the timed results in `acceptance/report.txt` or `acceptance/report.json`. A failed part makes
the command exit with a nonzero status. The release target is under 15 minutes.

### Personal training studio

Run a quarter of studio activity with `bun run sim population --world personal-training --days 90 --seed 1`.
Two coaches each offer one hour daily, at 09:00 and 17:00 UTC respectively. Each matched advance buys two
sessions. A booking reserves one credit. A coach declining releases the reservation. A change of time
requires fresh confirmation, and nobody can book or move into a slot that has started. A coach can confirm
only before the slot. Attendance, a no-show or a late cancellation of a confirmed session consumes one
credit. The late window starts 24 hours before the slot: inside it a client can no longer move the session,
only cancel it with the charge. A session the coach has not confirmed (including one the coach moved) can be
released by the client at any time without a charge. Only the assigned coach can close a session once it starts. Returning unused credits earns a cash refund. An attended session earns a coach fee.
The owner signs outgoing cash movements. The simulator flags owner-approved payments above the amount owed. The scheduling steward drafts internal reminders and proposes
bookings in shadow mode. The bookkeeper matches each bank receipt once.

Utilisation divides attended hours by available hours. The no-show rate divides absences by attended
sessions plus absences. Recognised revenue includes forfeited credits. Collections are gross cash receipts,
and refunds are reported separately. Unused sessions measure the service still owed. All amounts are
invented integer minor units.

### Replay and compare changes

Save a week's activity and its projections, then check the stored values with the current reducers.

```sh
bun run sim population --world event-services --days 7 --seed 1 --space week.db
bun run sim replay week.db
```

For an existing space, call `snapshotSpace(source, destination, modules)` from
`@singularity/sim` with the deployed modules before changing builds. Use a new destination
filename. On filesystems without hard links, publication uses an exclusive plain copy.
If a copy is interrupted, remove the `space-copy-*` directory beside the destination once the process has stopped. A replay or what-if that is killed leaves its working copies in a `sim-fork-*` (and, for what-if arms, `sim-*`) directory under the system temporary folder; remove them once the process has stopped. Pass `--keep` to `replay` or `whatif` to leave those working copies in place for inspection after a normal run.
Discard an incomplete destination before retrying. Replay lists each missing, obsolete or changed projection and exits with status 1
on a difference. Older files without snapshots report missing projections.

Fork the week at midnight UTC and give the steward a one-minute response delay.

```sh
bun run sim whatif week.db --at 2027-01-08 --change examples/event-services/configs/b.ts --days 7 --seed 2
```

Both arms start with all events through the cutoff. The simulator verifies the original log
on one copy, compacts the shortened log once, and verifies it before making one copy per arm. Historical events supply
opening balances and counts. Owner attention counts only new actions. The world starts a new
schedule from the cutoff. Populations restart their arrivals. Actors can use `resume` to act on pending
work. A cut before the first event uses normal setup. Pass `--world path/to/world.ts` if the
space name differs from the example world name.

Compare the usual steward with the faster steward across 50 paired seven-day populations.

```sh
bun packages/sim/cli.ts compare --world event-services --a examples/event-services/configs/a.ts --b examples/event-services/configs/b.ts --seeds 50
```

Each configuration exports a function from a world to its configured world. It can replace
actors, modules or world parameters. For each measurement, compare subtracts A from B for
each seed and averages the differences. Its 95% percentile interval resamples the seed pairs
2,000 times. A rate needs a denominator in both arms to contribute a pair. The JSON report
includes the pair count. The text report says when the interval includes zero.

## Contributing

Pull requests are limited to collaborators for now. Issues and discussions are welcome: bug reports, questions and ideas. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Please report vulnerabilities privately. See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Made by [LABS](https://labs.gt) in Guatemala City. The license does not cover the project names; see [TRADEMARKS.md](TRADEMARKS.md).
