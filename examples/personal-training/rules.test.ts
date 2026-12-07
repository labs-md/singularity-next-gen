import { expect, test } from "bun:test";
import type { Command, Event, Space } from "@singularity/kernel";
import { studio, terms } from "./studio";
import { promises } from "./reference";

// The studio's rules are pure decisions over the log, so a log and a time are all a test needs.
const slot = "2027-01-06T09:00:00.000Z";
const hour = 3_600_000;
const before = (ms: number) => new Date(Date.parse(slot) - ms);
function event(type: string, data: Record<string, unknown>): Event {
  return { type, data, v: 1, stream: "test", streamVersion: 1, seq: 1, id: type, space: "studio", at: "2027-01-04T00:00:00.000Z",
    actor: { kind: "person", id: "owner" }, principal: null, intent: null, command: null, prev: "", hash: "" };
}
const booked = [event("package.matched", { client: "ana", movement: "m" }),
  event("session.booked", { id: "s", client: "ana", coach: "coach-dawn", slot })];
const confirmed = [...booked, event("session.confirmed", { id: "s", client: "ana", coach: "coach-dawn", slot })];
function decide(log: Event[], type: string, input: unknown, actor: string, now: Date) {
  const space = { readLatest: () => log, now: () => now } as unknown as Space;
  const command: Command = { id: "c", type, input, actor: { kind: "person", id: actor }, principal: null, intent: { id: "training" }, expects: {} };
  return studio.routes.get(type)!.run(space, command);
}
const refused = (outcome: object) => "refusal" in outcome;

test("a move cannot dodge a no-show or a late cancellation", () => {
  const next = "2027-01-08T09:00:00.000Z";
  // After the session started, nobody can move it.
  for (const actor of ["ana", "coach-dawn"]) expect(refused(decide(confirmed, "session.move", { id: "s", slot: next }, actor, before(-30 * 60_000)))).toBe(true);
  // Inside the late window the client cannot move it; the coach still can.
  expect(decide(confirmed, "session.move", { id: "s", slot: next }, "ana", before(hour))).toMatchObject({ refusal: expect.stringContaining("Too late") });
  expect(refused(decide(confirmed, "session.move", { id: "s", slot: next }, "coach-dawn", before(hour)))).toBe(false);
  // Earlier than the window, the client can move it.
  expect(refused(decide(confirmed, "session.move", { id: "s", slot: next }, "ana", before(terms.lateCancelHours * hour + 1)))).toBe(false);
});

test("a coach cannot confirm a session after its slot, and a never-confirmed session releases its credit", () => {
  expect(decide(booked, "session.confirm", { id: "s" }, "coach-dawn", new Date(slot))).toMatchObject({ refusal: "Session has started." });
  expect(refused(decide(booked, "session.confirm", { id: "s" }, "coach-dawn", before(1)))).toBe(false);
  // The client can release a session the coach never confirmed once its slot has passed, without a charge.
  expect(decide(booked, "session.cancel", { id: "s" }, "ana", before(-hour))).toMatchObject({ events: [{ type: "session.released" }] });
  // Waiting must not pay: inside the late window an unconfirmed session is released free as well.
  expect(decide(booked, "session.cancel", { id: "s" }, "ana", before(hour))).toEqual({ events: [expect.objectContaining({ type: "session.released" })] });
  // A confirmed session inside the late window is charged.
  expect(decide(confirmed, "session.cancel", { id: "s" }, "ana", before(hour))).toMatchObject({ events: [{ type: "session.cancelled" }, { type: "session.charged" }] });
  expect(refused(decide(confirmed, "session.cancel", { id: "s" }, "ana", before(-hour)))).toBe(true);
});

test("a booking at the exact start of its slot is refused", () => {
  const log = [event("package.matched", { client: "ana", movement: "m" })];
  const input = { id: "t", client: "ana", coach: "coach-dawn", slot };
  expect(decide(log, "session.book", input, "owner", new Date(slot))).toMatchObject({ refusal: "Slot has already started." });
  expect(refused(decide(log, "session.book", input, "owner", before(1)))).toBe(false);
});

test("the promise check catches a session closed before it started", () => {
  const at = (time: string) => (line: ReturnType<typeof trace>) => ({ ...line, event: { ...line.event, at: time } });
  function trace(type: string, data: Record<string, unknown>) { return { kind: "event" as const, at: slot, event: event(type, data) }; }
  const lines = [at("2027-01-04T00:00:00.000Z")(trace("session.booked", { id: "s", coach: "coach-dawn", slot })),
    at("2027-01-05T00:00:00.000Z")(trace("session.closed", { id: "s", outcome: "attended" }))];
  expect(promises.inspect(lines)).toEqual(["Closed before session start"]);
});
