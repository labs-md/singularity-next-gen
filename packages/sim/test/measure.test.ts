import type { Line } from "../trace";
import { expect, test } from "bun:test";
import { measure as count, measurements, validateMeasurements } from "../measure";
import { rentalMeasurements } from "../../../examples/event-services/measurements";

function measure(lines: readonly Line[], owner: string) {
  return measurements([count(lines, owner, Date.UTC(2027, 0, 1), rentalMeasurements)], rentalMeasurements);
}

const actor = { kind: "person" as const, id: "owner" };
function event(type: string, data: Record<string, unknown>, minute = 0, stream = type): Line {
  const at = new Date(Date.UTC(2027, 0, 1, 0, minute)).toISOString();
  return { kind: "event", at, event: { at, type, data, stream, actor, seq: 1, v: 1,
    space: "test", streamVersion: 1, command: null, intent: null, principal: null, prev: "", hash: "", id: type } };
}
test("only the first sent quote sets response time and only received inquiries convert", () => {
  const lines = [event("inquiry.received", { id: "a" }), event("inquiry.received", { id: "b" }),
    event("quote.prepared", { id: "a" }, 1), event("quote.sent", { id: "a" }, 3), event("quote.sent", { id: "a" }, 7),
    ...["a", "a", "unknown"].map(id => event("booking.confirmed", { id }, 10))];
  expect(measure(lines, "owner")).toMatchObject({ meanFirstResponseMinutes: 3, responses: 1, conversion: 0.5 });
  expect(measure([], "owner")).toMatchObject({ meanFirstResponseMinutes: null, conversion: null });
});
test("worker agreement counts outstanding proposals across runs", () => {
  expect(measure([event("shadow.proposed", {})], "owner").workerAgreement).toBe(0);
  const row = (matched: boolean) => event("shadow.compared", { matched });
  const runs = [[event("shadow.proposed", {})], [event("shadow.proposed", {}), row(true), event("shadow.proposed", {}), row(true)],
    [event("shadow.proposed", {}), row(false)]].map(lines => count(lines, "owner", Date.UTC(2027, 0, 1)));
  expect(measurements(runs)).toMatchObject({ shadowCases: 4, shadowMatches: 2, workerAgreement: 0.5 });
});
test("personal command attempts consume owner attention", () => {
  const action = { kind: "action" as const, caller: { actor, principal: null }, input: { expects: {}, intent: null },
    operation: "gate.approve", at: new Date(0).toISOString() };
  expect(measure([action, { ...action, operation: "task.create" }, { ...action, input: {}, operation: "gate.held" },
    { ...action, caller: { actor: { kind: "agent", id: "agent" }, principal: "owner" } }], "owner"))
    .toMatchObject({ approvals: 1, otherOwnerActions: 1, estimatedOwnerMinutes: 3 });
});
test("overdue starts after the service day and excludes money already paid", () => {
  const lines = [event("inquiry.received", { id: "a", date: "2027-01-01" }),
    event("account.opened", { id: "due:a", kind: "receivable" }),
    event("movement.posted", { debit: "due:a", credit: "sales", amount: 200 }),
    event("movement.posted", { debit: "cash", credit: "due:a", amount: 50 })];
  expect(measure(lines, "owner")).toMatchObject({ owedMinorUnits: 150, overdueMinorUnits: 0 });
  expect(measure([...lines, event("clock", {}, 1440)], "owner").overdueMinorUnits).toBe(150);
});
test("waiting holds exclude approved, refused and expired commands", () => {
  const lines = ["a", "b", "c", "d"].map(id => event("gate.held", {}, 0, id));
  lines.push(event("gate.approved", {}, 1, "a"), event("gate.refused", {}, 1, "b"), event("gate.expired", {}, 1, "c"));
  expect(measure(lines, "owner").waitingHolds).toBe(1);
});

test("impossible replies are flagged and excluded from response time", () => {
  const lines = [event("inquiry.received", { id: "a" }, 2), event("quote.sent", { id: "a" }, 1)];
  expect(measure(lines, "owner")).toMatchObject({ invalidResponses: 1, responses: 0, meanFirstResponseMinutes: null });
});

test("one receivable's credit cannot settle another receivable", () => {
  const lines = ["a", "b"].flatMap(id => [event("inquiry.received", { id, date: "2027-01-01" }),
    event("account.opened", { id: "due:" + id, kind: "receivable" })]);
  lines.push(event("movement.posted", { debit: "due:a", credit: "due:b", amount: 50 }, 1440));
  expect(measure(lines, "owner")).toMatchObject({ owedMinorUnits: 50, overdueMinorUnits: 50, overpaidMinorUnits: 50 });
});

test("a hold stops waiting at its deadline without an approval attempt", () => {
  const deadline = event("clock", {}, 1);
  const held = event("gate.held", { command: { expiresAt: deadline.at } });
  expect(measure([held], "owner").waitingHolds).toBe(1);
  expect(measure([held, deadline], "owner").waitingHolds).toBe(0);
});

test("a pooled rate weights each observed case equally", () => {
  const rows = [{ matches: 1, cases: 1 }, { matches: 1, cases: 3 }];
  expect(measurements(rows, { countNames: ["matches", "cases"], count: () => rows[0], ratios: { agreement: ["matches", "cases"] } }).agreement).toBe(0.5);
});

test("weekly owner time requires a full week in each run", () => {
  const hour = { operatingOwnerMinutes: 3, simulatedWeeks: 1 / 168 };
  expect(measurements([hour]).ownerMinutesPerWeek).toBeNull();
  expect(measurements(Array(169).fill(hour)).ownerMinutesPerWeek).toBeNull();
  expect(measurements([{ ...hour, simulatedWeeks: 1 }]).ownerMinutesPerWeek).toBe(3);
});

test("a quote recorded before its inquiry leaves a later valid reply measurable", () => {
  const lines = [event("quote.sent", { id: "a" }), event("inquiry.received", { id: "a" }, 1),
    event("quote.sent", { id: "a" }, 4)];
  expect(measure(lines, "owner")).toMatchObject({ invalidResponses: 1, responses: 1, meanFirstResponseMinutes: 3 });
});

test("world measurements without declared counts get a clear error", () => {
  expect(() => validateMeasurements({ count: () => ({}) } as unknown as Parameters<typeof validateMeasurements>[0]))
    .toThrow("World measurements must declare countNames");
});
