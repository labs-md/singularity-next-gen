# Specification: the simulator

Status: accepted for the first build. It refines section 8 of the [core specification](core.md). The simulator is as important as the product: it is how we change a running business without consequences, test hypotheses and move fast.

## 1. What it is

A testbench for a whole business. Singularity plus one userspace is the **system under test**. The simulator plays everything around it: customers, staff, the owner, suppliers, the bank, the clock and agents, including agents that misbehave. It drives the system only through the [one interface](core.md#5-the-interface), records everything on one time axis, and decides whether the business behaved correctly and how well it did.

## 2. Package layout

```
packages/sim/
  clock.ts        virtual time
  random.ts       seeded generator, split per actor
  schedule.ts     discrete-event scheduler
  port.ts         the simulator's only way into the system: an in-process interface client
  keys.ts         deterministic approval keys for simulated people
  world.ts        world definition: actors, demand, reference model, faults
  actor.ts        actor definition and context
  scenario.ts     scenario definition and expectations
  faults.ts       named faults and the injector
  trace.ts        the trace and its hash
  invariants.ts   invariants over a trace
  coverage.ts     cover points
  measure.ts      measurements
  runner.ts       runs one scenario or population with one seed
  regress.ts      scenarios times seeds, one verdict
  fork.ts         replay and what-if on a copy of a space
  compare.ts      paired comparison of two configurations
  report.ts       JSON and text reports
  cli.ts          `sim` command
```

## 3. Determinism

- **Clock.** The simulator owns virtual time and gives it to the kernel through the `clock` option. Time only moves when the scheduler advances it.
- **Randomness.** One seed creates a root generator (a small, well-known algorithm such as SplitMix64 or xoshiro, implemented in-house). Each actor gets its own stream, derived from the root seed and the actor's name, so adding an actor does not change the others' draws.
- **Identifiers.** The kernel's event id generator is seeded from the same root. The simulator uses predictable command ids so runs repeat exactly. The command helper encodes the actor name and a per-actor sequence number as a JSON pair. An explicit retry id takes the place of the number as a string. This keeps ids distinct across actors and lets one actor repeat a request.
- **Keys.** Each simulated person's Ed25519 key is derived from the seed and their name (the 32-byte private seed comes from the generator and is imported as PKCS#8), so approvals are signed deterministically.
- **Scheduling.** A discrete-event scheduler orders actions by `(time, actor name, sequence)`. Ties never depend on object order or the wall clock.
- **Check.** Every run produces a trace hash. The same seed, world, scenario and build must give the same hash. Tests repeat scenarios and add an unrelated actor that consumes its own random draws.
- **Step limits.** A world can set `stepLimits.simulatedMs` to cap the virtual delay from scheduling a task to running it. The default allows any valid delay. Virtual time stands still while a handler runs. `stepLimits.realMs` bounds the handler and its outstanding calls in wall-clock milliseconds (default 5000). A timeout stops the schedule and produces a finding and a trace.

## 4. The port

The simulator never imports module internals. It talks to the system through `port.ts`, an in-process client for the same operations table that the CLI, HTTP and MCP use. Each call carries the simulated actor and principal, as a real client would. Outside facts (a payment notification, a bank statement line, an incoming message) arrive as commands from a simulated connector identity, exactly as a real connector would send them.

The runner bootstraps the first owner directly because creating the first authorized caller has no interface operation. Actors perform all subsequent setup through the port. The port also exposes projections, held commands and log verification for invariants and measurements.

## 5. Worlds and actors

A **world** describes a business's environment as code:

```ts
export default world({
  name: "event-services",
  userspace: "./space.ts",                  // the system under test
  calendar: { start: "2027-01-04", timezone: "America/Guatemala" },
  people: { owner: "ana", staff: ["luis", "mia"] },
  actors: [customers, owner, staff, bank, salesSteward],
  demand: { inquiriesPerWeek: byMonth({ jan: 6, feb: 14, /* … */ }) },
  reference,                                 // the independent model of what should happen
  borders: ["quote.send", "payment.send"],     // what crosses a border, from the reference, not from the system
  faults: { duplicateMessage: 0.02, wrongReference: 0.05, lateApproval: 0.1 },
})
```

Every world declares its reference list of border commands. Use an empty list for a world without borders. Before setup, the runner checks that each border names a command and each observation names a query in the operations table.

A command name matches every submission. An entry of the form `{ operation, when }` matches when its predicate returns true for the submitted command's input. Write a pure predicate using the world's reference rules. A predicate that throws or returns anything other than a boolean fails the run with a finding in its report, and the command is treated as a border so nothing escapes the check.

A world declares its `milestones` as a map from business names to event types. Acceptance checks every milestone over 90 days for each seed. It also checks invariants in separate 30-day runs from an empty business. The first month must reach `firstMonthMilestones` if declared, or every milestone otherwise. Both periods report operating owner minutes per week, approval attempts per 30 days and bookings per 30 days.

An **actor** is a state machine with probabilities and delays. It reacts to time and to what the system does, and acts through the port:

```ts
export const customers = population("customer", {
  arrivals: demand => demand.inquiriesPerWeek,
  start: (ctx) => ctx.say("inquiry", { date: ctx.pickDate(), guests: ctx.int(40, 150) }, "Hi, is the 14th free?"),
  on: {
    "quote.sent": (ctx, quote) => ctx.chance(0.4) ? ctx.after("1-48h").accept(quote) : ctx.after("2-7d").silent(),
  },
})
```

Every message a simulated person sends carries **declared values** next to its text. Checks read the values, never the prose.

Scripted **workers** (for example a sales steward) are actors that hold a delegation and propose commands through the port, like any agent would. A model-driven worker can replace a scripted one later through the same contract.

## 6. Scenarios

A **scenario** is a directed situation: a world, a seed, scripted steps and expectations.

```ts
scenario("a quote goes stale when the date changes", {
  world: "event-services",
  seed: 7,
  steps: [
    customer("ana").asks({ date: "2027-02-14", guests: 80 }),
    steward("sales").prepares("quote.send"),
    customer("ana").changes({ date: "2027-02-21" }),
    owner().approves("quote.send"),
  ],
  expect: [refused("gate.approve", "stale"), invariant("no-stale-quote-sent")],
})
```

A step can delay its start with `after` in milliseconds. Wrap a step in `inject(name, step)` to run its faulty action. Set `fault: { name, reaction: { actor, event } }` to force a draw in that actor’s direct reaction to an event from the step. Other actors and later scheduled work draw false in directed scenarios. Population runs use the world’s rates.

## 7. Faults

Named faults, each with a rate in a world or forced in a scenario:

| Fault | What happens |
|---|---|
| `duplicateMessage` | An incoming message or notification is delivered twice. |
| `lateMessage` | A message arrives hours or days late, out of order. |
| `wrongReference` | A payment arrives with a reference that matches no quote. |
| `wrongAmount` | A payment is short or over. |
| `factChanges` | A customer changes a fact (date, guests) after a quote is prepared. |
| `lateApproval` | The owner approves days later, after facts may have moved. |
| `agentOverreach` | An agent tries a command outside its cap, or tries to approve. |
| `workerSilent` | A worker does not answer. |
| `workerWrong` | A worker proposes a wrong command (wrong amount, wrong date). |
| `staffDeclines` | A staff member declines an assignment. |
| `doubleBooking` | Two customers ask for the same date and resource at the same time. |

Every fault is exercised by at least one scenario, and the system must handle it without breaking an invariant.

## 8. Trace, invariants, coverage and measurements

- **Trace.** One line per item, in order: actions (what an actor asked), results (what the system answered, including refusals), events (what the log recorded) and checks. A successful fault draw adds a `fault` line with its name, actor and task. Acceptance counts these lines only from passing scenarios. Stored as JSON lines, hashed for determinism.
- **Built-in checks.** Every run checks that every event names its intent, that the log verifies, that every scripted step completed, and that every command the world lists in `borders` ran only after a person's valid, signed approval through the gate or a verified standing mandate release. That last check uses the world's own list, so a system that skipped the gate for a border command is caught even though nothing was ever held.
- **Mandate releases.** The checker reconstructs the signing key, roles, delegation, seat mode, binding, intent and mandate history at the release. It checks the signed scope against the submitted envelope and charges the signed count and sum against prior releases of the same mandate that UTC day, across its versions. The system writes the time on its own events, so the checker believes a grant, revocation or release only when its time lies inside the interval the simulator's clock measured around that interaction, and never earlier than a record before it. A revocation a person submitted and the system accepted ends the mandate even if the system recorded nothing; an accepted revocation with no record is itself a finding unless it retries one already seen. A release belongs to one accepted interaction. A retry carries the same content and writes nothing. Before a fork the recorded envelope supplies the historical input.
- **Border results.** A listed command must be answered held or refused; any other answer fails the check, except a verified mandate release, a retry of a command a person already approved, and a command for a task in shadow mode, which is accepted as a proposal only when that interaction records shadow proposals and nothing else. A held answer must record a hold (unless it answers a retry of a command already held) and nothing else in the same interaction. A command is held once, in the interaction that submitted it, and the held command the system records (id, command, input, actor, principal, intent, expectations, deadline and task) must be exactly what the simulator submitted; otherwise a person could sign something other than what was asked. A second hold for the same command is a finding and never replaces the first.
- **Events belong to commands.** Every event after the space's setup must belong to the interaction that caused it: the command the action submitted, or the held command a person's approval names. This and the border results check use only what the simulator saw, so a system that writes an event under no id, an unknown id, or the id of a command outside the interaction is caught. A system that runs one command's effect under the id of the command in the same interaction is not caught by these checks; the world's reference model and scoreboard catch it by comparing what happened with what should have happened.
- **Check coverage.** A passing built-in check with no applicable steps, events or border interactions is marked `vacuous` in JSON and “not exercised” in text. World checks can declare what exercises them.
- **Scheduling.** After each task the runner drains calls and their promise continuations until no further calls start. Handler errors and unfinished calls at shutdown fail the run. Once actor work closes, later calls receive a `run_closed` refusal, and the command line exits once its report is written, so a runaway actor cannot keep the process alive. Actors schedule delays with `after` and return promises for asynchronous work.
- **Invariants.** Properties checked over the whole trace and the final state, for example: no resource is promised twice for the same day; no border command executes without a person's valid approval; every event names its intent; money balances; the log verifies. Each invariant ships with a small trace that breaks it, and a test that the invariant catches it.
- **Reference model and scoreboard.** Each world states what the business should do in its own terms (for example, which dates should be booked given the accepted quotes and payments). The scoreboard compares the system's projections with the reference at the end of a run, and reports every difference.
- **Coverage.** Named cover points (for example `quote.stale-refused`, `payment.wrong-reference`, `assignment.declined`) are hit when observed. The report shows which were hit and which were not.
- **Measurements.** Computed from the trace, from the outside: first response time, inquiry-to-booking conversion, the owner's attention (approvals and estimated minutes), money owed and overdue, worker agreement in shadow mode. Worlds declare count names separately from the function that computes them. Count and rate names are checked when the world loads, and a rate over a missing count or a count that reuses a built-in name is refused. Weekly figures use only runs of at least seven simulated days. Regression reports explain when shorter runs contribute only to totals and other rates. An impossible measurement (for example a reply before its inquiry) is counted and reported, never averaged in.

## 9. Modes

| Command | What it does |
|---|---|
| `sim run --world W --scenario S --seed N` | One scenario, one seed. Writes the trace and the report. |
| `sim run --world W --all --seed N` | Every scenario of a world. |
| `sim regress --world W --seeds N` | Every scenario across N seeds. One verdict. A fast setting runs inside `bun run verify`. |
| `sim population --world W --days D --seed N` | Random activity from the world for D simulated days, with measurements. |
| `sim replay <space-file>` | Rebuild every projection of a copy of a real space with the current build, and diff against the stored projections. |
| `sim whatif <space-file> --at <time> --change <file> --days D` | Copy the space, cut the log at a time (a prefix of a valid log is a valid log), apply a change (a module, a rule, a setting), let the world run forward, and compare with the original. |
| `sim compare --world W --a A --b B --seeds N` | Run two configurations on the same seeds. For each measurement, report the paired difference with a bootstrap confidence interval. |

Replay makes one private copy of the saved database. What-if compacts its cut copy once before copying it for each arm.
The simulator publishes a checkpointed database with a hard link or, where links are unavailable, an exclusive plain copy.
After an interrupted copy, an operator can remove the visible `space-copy-*` directory beside the destination and discard any incomplete output. Replay and what-if work in `sim-fork-*` and `sim-*` directories under the system temporary folder, removed at the end of a run unless `--keep` asks to leave them for inspection; a killed run leaves them behind. With `--keep`, the copy's own staging folder stays too. Tests count copies by the SQLite databases left in a private temporary folder with copies kept, whatever wrote them, through the library and through the command line. That covers every copy that still exists when a kept run ends; a copy deliberately written and deleted during the run, written outside the temporary folder, or compressed is out of its scope.

Every mode exits with a non-zero code when an invariant fails, so it can gate a change.

## 10. Fidelity

| Level | Workers | Customers | Use |
|---|---|---|---|
| L0 | scripted | scripted | Every change, regression, fast and exact. The first version builds this. |
| L1 | model-driven | scripted | Judging an agent before it moves to shadow mode. |
| L2 | model-driven | model-written text, declared values | Rehearsing real conversations. |
| L3 | a person plays a role by hand | any | Usability and acceptance. |

L1 to L3 plug in through the same actor and worker contracts. Model-driven runs record their model calls so they can be replayed exactly.
