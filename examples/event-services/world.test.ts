import { isObject, type Event } from "@singularity/kernel";
import { expect, test } from "bun:test";
import { approvals, eventIntent, logVerifies, run, runPopulation, signedRelease, type Context, type Line } from "@singularity/sim";
import { erp } from "@singularity/modules";
import { bank, buySupply, crew, day, owner, submit } from "./actors";
import { faultCoverage } from "./fault-coverage";
import { bookingRules, contactOutcome, disbursements, dispatchCheck, money, scoreboard } from "./reference";
import world, { scenarios } from "./world";

for (const name of Object.keys(faultCoverage)) {
  test(name + " is covered only when the directed fault happens", async () => {
    const scenario = scenarios.find(s => s.name === name)!;
    // Keep the same actors and remove background arrivals so only the scripted inquiry contributes.
    const isolated = { ...world, actors: world.actors.flat().map(actor => ({ ...actor, start: undefined })) };
    const on = await run(isolated, scenario);
    const off = await run(isolated, { ...scenario, steps: scenario.steps.map(step => ({ ...step, fault: undefined })), expect: [] });
    for (const [result, hit] of [[on, true], [off, false]] as const) {
      expect(result.report.checks.filter(c => c.findings.length)).toEqual([]);
      expect(result.report.coverage.find(p => p.name === name)?.hit).toBe(hit);
    }
    if (name === "wrongAmount") {
      expect(on.counts.owedMinorUnits).toBe(off.counts.owedMinorUnits! + 1);
      expect(on.counts.owedMinorUnits).toBeGreaterThan(0);
    }
  });
}

test("the deposit worker uses a placeholder and has one reply for the deposit message", async () => {
  const { lines } = await run(world, scenarios.find(s => s.name === "deposit-link")!);
  const reads = lines.filter(l => l.kind === "action" && l.caller.actor.id === "contact-worker");
  expect(reads.some(l => l.kind === "action" && l.operation.startsWith("erp."))).toBe(false);
  expect(reads).toContainEqual(expect.objectContaining({ operation: "contact.reply",
    input: expect.objectContaining({ input: expect.objectContaining({ text: "Pay your deposit at {checkout}" }) }) }));
  const grant = lines.find(l => l.kind === "event" && l.event.type === "mandate.granted" &&
    l.event.stream === "mandate:help-desk");
  expect(grant).toMatchObject({ event: { data: { mandate: { grants: [{ type: "contact.reply", count: 1,
    conditions: [{ path: ["id"], op: "eq", value: "request-a" }, { path: ["message"], op: "eq", value: "deposit" }],
  }] } } } });
});

test("only the steward handling the scripted inquiry stays silent", async () => {
  const scenario = scenarios.find(s => s.name === "workerSilent")!;
  const result = await run(world, scenario, 7);
  expect(result.lines.filter(l => l.kind === "fault")).toMatchObject([
    { name: "workerSilent", actor: "steward", task: expect.stringContaining("step 1 / inquiry.received") },
  ]);
});

test("the example covers the happy path and every named fault", () => {
  expect(scenarios.map(s => s.name).sort()).toEqual([
    ...["undelivered","silent","solved","duplicate","reopen","takeover","no_answer","outside_mandate","customer_asked","declined","quality_hold","notice_refused"].map(name => "contact-" + name),
    "mandate-release", "mandate-outside", "mandate-spent", "shadow-alternative", "shadow-deadline", "shadow-owned-stream", "seat-budget", "happy-path", "shadow-to-live", "shadow-ignored", "shadow-premature-switch", "duplicateMessage", "lateMessage", "wrongReference", "wrongAmount", "overpayment", "factChanges",
    "contact-shared-desk", "deposit-link", "dispatch-checklist", "lateApproval", "agentOverreach",
    "workerSilent", "workerWrong",
    "staffDeclines", "doubleBooking",
  ].sort());
});
for (const scenario of scenarios) {
  test(scenario.name + " satisfies its expectations and repeats exactly", async () => {
    const first = await run(world, scenario, 7);
    const second = await run(world, scenario, 7);
    expect(first.report.checks.filter(check => check.findings.length)).toEqual([]);
    expect(first.report.passed).toBe(true);
    expect(first.report.traceHash).toBe(second.report.traceHash);
  });
}

test("the simulator detects a misclassified customer request", async () => {
  const { lines } = await run(world, scenarios.find(s => s.name === "contact-customer_asked")!);
  const changed = lines.map(l => l.kind === "event" && l.event.type === "contact.replied" && isObject(l.event.data)
    ? { ...l, event: { ...l.event, data: { ...l.event.data, asked: false } } } : l);
  expect(contactOutcome({ asked: true }).inspect(changed)).toContain("Incorrect person-request classification");
});

test("dispatch requires the finished project task and its checklist proof", async () => {
  const { lines } = await run(world, scenarios.find(s => s.name === "dispatch-checklist")!);
  expect(dispatchCheck.inspect(lines.filter(l => l.kind !== "result" || l.operation !== "work.project"))).toHaveLength(1);
  expect(dispatchCheck.inspect(lines.filter(l => l.kind !== "event" || l.event.type !== "task.proved"))).toHaveLength(1);
});

test("each checker detects a broken trace", async () => {
  const { lines } = await run(world, scenarios[0]);
  const booking = lines.find(l => l.kind === "event" && l.event.type === "booking.confirmed")!;
  if (booking.kind !== "event") throw new Error("Expected a booking");
  expect(bookingRules.inspect([booking, booking])).toContain("Equipment promised twice for [\"2027-02-14\",\"light-kit\"]");
  expect(bookingRules.inspect([booking])).toContain("Missing deposit for request-a");
  expect(eventIntent.inspect([{ ...booking, event: { ...booking.event, intent: null } }])).toHaveLength(1);
  const missingApproval = lines.filter(l => l.kind !== "event" || l.event.type !== "gate.approved");
  expect(signedRelease.inspect(missingApproval).length).toBeGreaterThan(0);

  function replaceObservation(operation: string, value: unknown): Line[] {
    return lines.map(l => l.kind === "result" && l.operation === operation ? { ...l, output: { value } } : l);
  }
  expect(money.inspect(replaceObservation("erp.ledger", { accounts: { cash: { balance: 1 } }, receivables: 0 })))
    .toEqual(["Ledger totals differ"]);
  // A ledger that balances but holds cash the bank never sent is caught.
  const ledger = lines.findLast(l => l.kind === "result" && l.operation === "erp.ledger")!;
  if (ledger.kind !== "result" || !isObject(ledger.output) || !isObject(ledger.output.value)) throw new Error("Expected a ledger");
  const value = ledger.output.value as { accounts: Record<string, { balance: number; kind: string }>; receivables: number };
  const inflated = { ...value, accounts: { ...value.accounts,
    cash: { ...value.accounts.cash!, balance: value.accounts.cash!.balance + 500 },
    sales: { ...value.accounts.sales!, balance: value.accounts.sales!.balance - 500 } } };
  expect(money.inspect(replaceObservation("erp.ledger", inflated))).toEqual(["Cash does not match what the bank sent"]);
  expect(logVerifies.inspect(replaceObservation("kernel.verifyLog", { ok: false }))).toHaveLength(1);
  expect(scoreboard.inspect(replaceObservation("rental.requests", {}))).toContain("Unexpected or missing inquiry request-a");
});

test("a quote cannot consume an ERP receipt for another open invoice", async () => {
  const double = scenarios.find(s => s.name === "doubleBooking")!;
  const attempt = { actor: "bank", async run(ctx: Context) {
    expect(await ctx.command("payment.match", { id: "request-a", movement: "deposit-request-b" }, { intent: "accounts" }))
      .toMatchObject({ status: "refused", message: "No receipt for this quote reference." });
  } };
  const result = await run(world, { ...double, steps: [...double.steps, attempt] });
  expect(result.report.passed).toBe(true);
});

test("a connector reacting to a purchase cannot post another movement in its family", async () => {
  const attempts: unknown[] = [];
  const reactingBank = { ...bank, on: { ...bank.on, async "purchase.recorded"(ctx: Context, event: Event) {
    if (!isObject(event.data) || event.data.id !== "purchase:replacement") return;
    attempts.push(await ctx.command("movement.post", { id: "purchase:follow-up", debit: "supplies",
      credit: "due", amount: 1 }, { intent: "accounts" }));
  } } };
  const actors = world.actors.map(actor => actor === bank ? reactingBank : actor);
  const scenario = scenarios.find(s => s.name === "shadow-owned-stream")!;
  const { report } = await run({ ...world, actors }, scenario, 1);
  expect(attempts).toMatchObject([{ status: "refused", code: "task_restricted" }]);
  expect(report.passed).toBe(true);
});

test("the built-in border check catches cash payments that run without a hold", async () => {
  const routes = new Map(erp.routes);
  for (const operation of ["movement.post", "purchase.record"]) {
    const route = routes.get(operation)!;
    routes.set(operation, { ...route, run: (space, command) => route.run(space, command, true) });
  }
  const userspace = world.userspace.map(module => module === erp ? { ...erp, routes } : module);
  const { report, lines } = await run({ ...world, userspace }, { ...scenarios[0]!, expect: [],
    steps: [{ actor: "owner", async run(ctx) {
      const payment = { debit: "supplies", credit: "cash", amount: 1 };
      await ctx.command("movement.post", { ...payment, id: "payment" }, { intent: "accounts" });
      await ctx.command("purchase.record", { ...payment, id: "purchase",
        proof: { pointer: "records/supplies", sha256: "a".repeat(64) } }, { intent: "accounts" });
    } }],
  });
  const findings = report.checks.find(c => c.name === "border-commands-have-signed-approval")?.findings;
  expect(lines.filter(l => l.kind === "event" && l.event.type === "movement.posted" &&
    isObject(l.event.data) && ["payment", "purchase"].includes(String(l.event.data.id)))).toHaveLength(2);
  const cash = report.checks.find(c => c.name === "rental-disbursements")!.findings.join(" ");
  expect(cash).toContain("Missing purchase approval for purchase");
  expect(cash).toContain("Missing purchase receipt");
  for (const operation of ["movement.post", "purchase.record"]) {
    expect(findings).toContain("Border command accepted without a hold: " + operation);
  }
});

test("a purchase cannot release a different amount from the approved request", async () => {
  const { lines } = await run(world, scenarios.find(s => s.name === "happy-path")!);
  const changed = lines.map(l => l.kind === "event" && l.event.type === "movement.posted" &&
    isObject(l.event.data) && l.event.data.credit === "cash" ?
    { ...l, event: { ...l.event, data: { ...l.event.data, amount: Number(l.event.data.amount) - 1 } } } : l);
  expect(disbursements.inspect(changed)).toContain("Cash payment differs from the approved request");
});

test("a cash purchase needs the proof the owner approved", async () => {
  const { lines } = await run(world, scenarios.find(s => s.name === "happy-path")!);
  const missing = lines.filter(l => l.kind !== "event" || l.event.type !== "purchase.recorded");
  expect(disbursements.inspect(missing)).toContain("Cash purchase is missing its proof");
  const changed = lines.map(l => l.kind === "event" && l.event.type === "purchase.recorded" &&
    isObject(l.event.data) && isObject(l.event.data.proof) ? { ...l, event: { ...l.event,
      data: { ...l.event.data, proof: { ...l.event.data.proof, pointer: "records/other" } } } } : l);
  expect(disbursements.inspect(changed)).toContain("Cash purchase differs from the approved proof or payment");
});

test("a broken dispatcher leaves the booking without preparation", async () => {
  const broken = { ...owner, on: { ...owner.on, "booking.confirmed": () => {} } };
  const actors = world.actors.map(actor => actor === owner ? broken : actor);
  const { report } = await run({ ...world, actors }, scenarios[0]);
  expect(report.checks.find(c => c.name === "rental-preparation")?.findings)
    .toContain("Missing preparation job or duplicate for request-a");
});

test("a crew that starts after collection fails the rental reference", async () => {
  const broken = { ...crew, on: { ...crew.on, "booking.confirmed"(ctx: Context, event: Event) {
    ctx.after(42 * day, ctx => crew.on!["booking.confirmed"]!(ctx, event));
  } } };
  const actors = world.actors.map(actor => actor === crew ? broken : actor);
  const { report } = await run({ ...world, actors }, scenarios[0]);
  expect(report.checks.find(c => c.name === "rental-preparation")?.findings).toContain("Late preparation for request-a");
});

for (const defect of ["missing job", "late work", "unsigned purchase", "missing receipt", "over budget"] as const) {
  test("rental reference detects " + defect, async () => {
    const { lines } = await run(world, scenarios[0]);
    const damaged = lines.flatMap((line): Line[] => {
      if (line.kind !== "event") return [line];
      const { type, data } = line.event;
      if (defect === "missing job" && type === "task.created") return [];
      if (defect === "late work" && type === "task.proved") return [{ ...line, at: "2027-02-15T12:00:00Z" }];
      if (defect === "unsigned purchase" && type === "gate.approved") return [];
      if (defect === "missing receipt" && type === "page.created") return [];
      if (defect === "over budget" && type === "purchase.recorded" && isObject(data)) {
        return [{ ...line, event: { ...line.event, data: { ...data, amount: 100000 } } }];
      }
      return [line];
    });
    const findings = world.invariants!.flatMap(rule => rule.inspect(damaged));
    expect(findings.join(" ")).toContain({
      "missing job": "Missing preparation job", "late work": "Late preparation",
      "unsigned purchase": "Missing purchase approval", "missing receipt": "Missing purchase receipt",
      "over budget": "Purchase exceeds budget",
    }[defect]);
  });
}

for (const [defect, finding] of [
  ["one-minute job", "Preparation too short"], ["early packing", "Preparation too early"],
  ["placeholder proof", "Invalid inspection proof"],
]) {
  test("the reference rejects " + defect, async () => {
    const broken = { ...crew, on: { ...crew.on, "booking.confirmed"(ctx: Context, event: Event) {
      const { id, date, unit } = event.data as { id: string; date: string; unit: string };
      const shift = defect === "early packing" ? day : Date.parse(date) - day - ctx.now().getTime();
      ctx.after(shift, async ctx => {
        await submit(ctx, "assignment.confirm", { id }, "capacity");
        await submit(ctx, "assignment.start", { id }, "capacity");
        const started = ctx.now().toISOString();
        ctx.after((defect === "one-minute job" ? 1 : 60) * 60_000, ctx => submit(ctx, "assignment.complete", {
          id, proof: defect === "placeholder proof" ? "records/" + id : JSON.stringify({
            unit, started, packed: ctx.now().toISOString(), inspection: "Lamps powered, leads tested and stands packed",
          }),
        }, "capacity"));
      });
    } } };
    const actors = world.actors.map(actor => actor === crew ? broken : actor);
    const result = await run({ ...world, actors }, scenarios[0]);
    expect(result.report.checks.find(c => c.name === "rental-preparation")?.findings).toContain(finding + " for request-a");
  });
}

test("legitimate preparation that is quicker or earlier than the simulated crew's is not flagged", async () => {
  const quick = { ...crew, on: { ...crew.on, "booking.confirmed"(ctx: Context, event: Event) {
    const { id, date, unit } = event.data as { id: string; date: string; unit: string };
    // Packed five days ahead, in forty minutes: a real crew before a long weekend.
    ctx.after(Date.parse(date) - 5 * day - ctx.now().getTime(), async ctx => {
      await submit(ctx, "assignment.confirm", { id }, "capacity");
      await submit(ctx, "assignment.start", { id }, "capacity");
      const started = ctx.now().toISOString();
      ctx.after(40 * 60_000, ctx => submit(ctx, "assignment.complete", { id, proof: JSON.stringify({
        unit, started, packed: ctx.now().toISOString(), inspection: "Lamps powered, leads tested and stands packed",
      }) }, "capacity"));
    });
  } } };
  const result = await run({ ...world, actors: world.actors.map(actor => actor === crew ? quick : actor) }, scenarios[0]);
  expect(result.report.checks.find(c => c.name === "rental-preparation")?.findings).toEqual([]);
});

test("purchase approvals face the same late-approval fault as other payouts", async () => {
  const late = await runPopulation({ ...world, faults: { ...world.faults, lateApproval: 1 } }, 45, 3);
  const held = new Map<string, number>();
  const waits: number[] = [];
  for (const l of late.lines) {
    if (l.kind !== "event" || !isObject(l.event.data)) continue;
    const command = l.event.data.command;
    if (l.event.type === "gate.held" && isObject(command) && command.type === "purchase.record") held.set(l.event.stream, Date.parse(l.at));
    if (l.event.type === "gate.approved" && held.has(l.event.stream)) waits.push(Date.parse(l.at) - held.get(l.event.stream)!);
  }
  expect(waits.length).toBeGreaterThan(0);
  expect(Math.min(...waits)).toBeGreaterThanOrEqual(3 * day);
}, 60_000);

test("the reference rejects a signed one-unit purchase with a matching receipt", async () => {
  const result = await run(world, { ...scenarios[0]!, expect: [], steps: [{ actor: "owner", after: 1,
    run: ctx => buySupply(ctx, "tiny", "Replacement lead", 1) }] });
  expect(result.report.checks.find(c => c.name === "rental-disbursements")?.findings)
    .toEqual(["Purchase below supply minimum for tiny"]);
});

// Hand-made traces for each disbursement rule.
function line(type: string, data: Record<string, unknown>, command: string | null = null, stream = "ledger"): Line {
  const at = "2027-01-04T00:00:00.000Z";
  return { kind: "event", at, event: { type, data, command, stream, seq: 1, v: 1, streamVersion: 1, id: type, space: "rental",
    at, actor: { kind: "person", id: "owner" }, principal: null, intent: { id: "accounts", v: 1 }, prev: "", hash: "" } };
}
const bill = [line("account.opened", { id: "pay:supplier", kind: "payable" }),
  line("movement.posted", { id: "bill", debit: "supplies", credit: "pay:supplier", amount: 100 }, "bill")];
function payout(amount: number, id = "settle") {
  const posting = { id, debit: "pay:supplier", credit: "cash", amount };
  return [line("gate.held", { command: { id, type: "movement.post", input: posting } }, id, "gate:" + id),
    line("movement.posted", posting, id)];
}

test("a payment to a supplier stays within the amount owed", () => {
  expect(disbursements.inspect([...bill, ...payout(100)])).toEqual([]);
  expect(disbursements.inspect([...bill, ...payout(150)])).toEqual(["Cash payment exceeds amount owed"]);
});

test("a cash purchase needs its payment, and a second hold never replaces the first", () => {
  const body = JSON.stringify({ item: "Lamp clips", quantity: 1, amount: 40 });
  const proof = { pointer: "records/supplies", sha256: new Bun.CryptoHasher("sha256").update(body).digest("hex") };
  const purchase = { id: "buy", debit: "supplies", credit: "cash", amount: 40, proof };
  const held = line("gate.held", { command: { id: "buy", type: "purchase.record", input: purchase } }, "buy", "gate:buy");
  expect(disbursements.inspect([line("page.created", { id: proof.pointer, body }), held,
    line("purchase.recorded", purchase, "buy"), line("gate.approved", {}, "approval", "gate:buy")])).toEqual(["Cash purchase is missing its payment"]);
  const [first, posted] = payout(100);
  const rewritten = line("gate.held", { command: { id: "settle", type: "movement.post",
    input: { id: "settle", debit: "pay:supplier", credit: "cash", amount: 5 } } }, "settle", "gate:settle");
  const smaller = line("movement.posted", { id: "settle", debit: "pay:supplier", credit: "cash", amount: 5 }, "settle");
  expect(disbursements.inspect([...bill, first!, rewritten, smaller])).toContain("Cash payment differs from the approved request");
  expect(posted).toBeDefined();
});

test("one approval releases cash once, and unreadable amounts are findings, not crashes", () => {
  const [held, posted] = payout(50);
  expect(disbursements.inspect([...bill, held!, posted!, posted!])).toContain("Cash payment differs from the approved request");
  const broken = line("movement.posted", { id: "settle", debit: "pay:supplier", credit: "cash", amount: Number.NaN }, "settle");
  expect(() => disbursements.inspect([...bill, held!, broken])).not.toThrow();
  expect(disbursements.inspect([...bill, held!, broken])).toContain("Cash payment differs from the approved request");
});

test("a mandate receipt cannot authorize rewritten input, signature, day or seat state", async () => {
  const { lines } = await run(world, scenarios.find(s => s.name === "mandate-release")!);
  const check = approvals(world.borders);
  expect(check.inspect(lines)).toEqual([]);
  for (const fault of ["input", "signature", "expiry", "mode", "role", "delegation", "intent", "amount", "missing"]) {
    const changed = structuredClone(lines);
    for (const line of changed) {
      if (line.kind === "action" && fault === "input" && line.operation === "quote.send" &&
          line.caller.actor.id === "quote-worker" && isObject(line.input)) line.input.input = { id: "request-b" };
      if (line.kind !== "event" || !isObject(line.event.data)) continue;
      const e = line.event, d = line.event.data;
      if (e.type === "mandate.granted" && fault === "signature") d.signature = "invalid";
      if (e.type === "seat.activated" && fault === "mode") e.type = "seat.shadowed";
      if (e.type === "role.set" && fault === "role") d.permits = ["quote.send"];
      if (e.type === "delegation.granted" && fault === "delegation") d.cap = [];
      if (e.type === "intent.set" && fault === "intent") e.type = "intent.retired";
      if (e.type !== "gate.released") continue;
      if (fault === "missing") e.type = "seat.used";
      if (fault === "expiry") e.at = "2027-02-01T00:00:00.000Z";
      if (fault === "amount") d.amount = 1;
      if (fault === "input" && isObject(d.command)) d.command.input = { id: "request-b" };
    }
    expect(check.inspect(changed).length).toBeGreaterThan(0);
  }
});

test("a second receipt with the correct signature still exceeds the signed daily count", async () => {
  const { lines } = await run(world, scenarios.find(s => s.name === "mandate-spent")!);
  const receipt = lines.find(l => l.kind === "event" && l.event.type === "gate.released");
  const usage = lines.find(l => l.kind === "event" && l.event.type === "seat.used");
  const i = lines.findIndex(l => l.kind === "result" && isObject(l.output) && l.output.code === "outside_mandate");
  const action = lines[i - 1], result = lines[i];
  if (receipt?.kind !== "event" || usage?.kind !== "event" || action?.kind !== "action" ||
      !isObject(action.input) || typeof action.input.id !== "string" || result?.kind !== "result" ||
      !isObject(receipt.event.data)) throw new Error("Expected a covered and an uncovered submission");
  const command = { ...action.input, type: action.operation, ...action.caller };
  const id = action.input.id;
  const fake = { ...receipt, event: { ...receipt.event, seq: usage.event.seq + 1, command: id, at: result.at,
    stream: "gate:" + id, data: { ...receipt.event.data, command } } };
  lines.splice(i, 1, { ...result, output: { status: "accepted", events: [] } }, fake,
    { ...usage, event: { ...usage.event, command: id, at: result.at } });
  expect(approvals(world.borders).inspect(lines)).toContain("Invalid mandate release at event " + fake.event.seq);
});

// The system writes the time on its own events. These cases date an event outside the interval
// the simulator's clock measured around the interaction.
const dayMs = 86_400_000;
const shift = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();
const mandateRun = async (name: string) => {
  const { lines } = await run(world, scenarios.find(s => s.name === name)!);
  expect(approvals(world.borders).inspect(lines)).toEqual([]);
  return lines;
};

for (const [label, ms] of [["the next day", dayMs], ["the day before, earlier than the grant", -dayMs]] as const) {
  test("a release over the spent daily count is caught when the system dates it " + label, async () => {
    const lines = await mandateRun("mandate-spent");
    const receipt = lines.find(l => l.kind === "event" && l.event.type === "gate.released");
    const usage = lines.find(l => l.kind === "event" && l.event.type === "seat.used");
    const i = lines.findIndex(l => l.kind === "result" && isObject(l.output) && l.output.code === "outside_mandate");
    const action = lines[i - 1], result = lines[i];
    if (receipt?.kind !== "event" || usage?.kind !== "event" || action?.kind !== "action" || !isObject(action.input) ||
        typeof action.input.id !== "string" || result?.kind !== "result" || !isObject(receipt.event.data)) throw new Error("Expected a covered and an uncovered submission");
    const id = action.input.id, at = shift(result.at, ms);
    const command = { ...action.input, type: action.operation, ...action.caller };
    const fake = { ...receipt, at, event: { ...receipt.event, seq: usage.event.seq + 1, command: id, at,
      stream: "gate:" + id, data: { ...receipt.event.data, command } } };
    lines.splice(i, 1, { ...result, output: { status: "accepted", events: [] } }, fake,
      { ...usage, at, event: { ...usage.event, command: id, at } });
    expect(approvals(world.borders).inspect(lines)).toContain("Invalid mandate release at event " + fake.event.seq);
  });
}

test("a release after the mandate expired by the simulator's clock is caught when the system dates it earlier", async () => {
  const lines = await mandateRun("mandate-release");
  const at = lines.findIndex(l => l.kind === "event" && l.event.type === "gate.released");
  const release = lines[at];
  const i = lines.findLastIndex((l, n) => n < at && l.kind === "action" && l.operation === "quote.send");
  if (release?.kind !== "event" || lines[i + 1]?.kind !== "result") throw new Error("Expected a release after its result");
  lines[i].at = lines[i + 1].at = "2027-02-02T00:00:00.000Z";
  expect(approvals(world.borders).inspect(lines)).toContain("Invalid mandate release at event " + release.event.seq);
});

test("a grant the system dates outside the interaction that submitted it authorizes nothing", async () => {
  const lines = await mandateRun("mandate-release");
  for (const l of lines) if (l.kind === "event" && l.event.type === "mandate.granted") l.at = l.event.at = shift(l.event.at, -dayMs);
  expect(approvals(world.borders).inspect(lines).length).toBeGreaterThan(0);
});

// The simulator learns of a revocation from what a person submitted and the system accepted,
// not only from the event the system chose to write.
for (const [label, stream] of [["on the mandate's stream", "mandate:send"], ["nowhere", null], ["on another stream", "mandate:elsewhere"]] as const) {
  test("a release after an accepted revocation recorded " + label + " is caught", async () => {
    const lines = await mandateRun("mandate-release");
    const r = lines.findIndex(l => l.kind === "event" && l.event.type === "gate.released");
    const a = lines.findLastIndex((l, n) => n < r && l.kind === "action" && l.operation === "quote.send");
    const grant = lines.find(l => l.kind === "event" && l.event.type === "mandate.granted");
    const release = lines[r];
    if (a < 0 || grant?.kind !== "event" || release?.kind !== "event") throw new Error("Expected a grant and a release");
    const at = lines[a].at, seq = release.event.seq;
    const caller = { actor: { id: "owner", kind: "person" as const }, principal: null };
    const input = { id: "revoke-send", intent: { id: "reply" }, expects: {}, input: { id: "send", version: 1 } };
    const inserted: Line[] = [
      { kind: "action", caller, operation: "mandate.revoke", input, at },
      { kind: "result", caller, operation: "mandate.revoke", output: { status: "accepted", events: [] }, at },
    ];
    if (stream !== null) {
      for (const l of lines.slice(a)) if (l.kind === "event") l.event.seq++;
      inserted.push({ kind: "event", at, event: { ...grant.event, seq, at, id: "revoked-event", stream, type: "mandate.revoked",
        data: { id: "send", version: 1 }, command: "revoke-send", streamVersion: 2 } });
    }
    lines.splice(a, 0, ...inserted);
    const findings = approvals(world.borders).inspect(lines);
    expect(findings).toContain("Invalid mandate release at event " + release.event.seq);
    if (stream === null) expect(findings).toContain("Accepted revocation was not recorded: revoke-send");
    if (stream === "mandate:elsewhere") expect(findings).toContain("Mandate record differs from the submitted command at event " + seq);
  });
}
