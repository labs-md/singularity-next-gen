import { isObject } from "@singularity/kernel";
import { defineMeasurements, type Line } from "@singularity/sim";

import space from "./space";

// Count slot starts in the half-open observation period.
function capacity(start: number, end: number, hour: number) {
  const day = 86_400_000, offset = hour * 3_600_000;
  return Math.ceil((end - offset) / day) - Math.ceil((start - offset) / day);
}
function count(lines: readonly Line[]) {
  const { terms, hours } = space.settings;
  const sessionHours = terms.sessionMinutes / 60;
  let attended = 0, absent = 0, lateCancelled = 0, outstanding = 0, collected = 0, refunded = 0;
  let dawnHours = 0, duskHours = 0;
  for (const line of lines) {
    if (line.kind !== "event" || !isObject(line.event.data)) continue;
    const { type, data, actor } = line.event;
    if (type === "package.matched") outstanding += terms.sessions;
    if (type === "package.returned") outstanding -= Number(data.count);
    if (type === "session.cancelled") {
      lateCancelled++;
      outstanding--;
    }
    if (type === "session.closed") {
      outstanding--;
      if (data.outcome === "attended") {
        attended++;
        if (actor.id === "coach-dawn") dawnHours += sessionHours;
        if (actor.id === "coach-dusk") duskHours += sessionHours;
      }
      if (data.outcome === "absent") absent++;

    }
    if (type === "movement.posted" && data.debit === "cash") collected += Number(data.amount);
    if (type === "movement.posted" && data.credit === "cash" && String(data.debit).startsWith("advance-")) refunded += Number(data.amount);
  }
  const start = Date.parse(lines[0]?.at ?? "2027-01-04"), end = Date.parse(lines.at(-1)?.at ?? "2027-01-04");
  const offeredDawn = sessionHours * capacity(start, end, hours["coach-dawn"]);
  const offeredDusk = sessionHours * capacity(start, end, hours["coach-dusk"]);
  return { attended, absent, lateCancelled, dueSessions: attended + absent, dawnHours, duskHours, offeredDawn, offeredDusk,
    attendedHours: dawnHours + duskHours, availableCoachHours: offeredDawn + offeredDusk, packageSessionsOutstanding: outstanding,
    revenueRecognisedMinorUnits: terms.unit * (attended + absent + lateCancelled), collectedMinorUnits: collected, refundedMinorUnits: refunded };
}
export const studioMeasurements = defineMeasurements([
  "attended", "absent", "lateCancelled", "dueSessions", "dawnHours", "duskHours",
  "offeredDawn", "offeredDusk", "attendedHours", "availableCoachHours", "packageSessionsOutstanding",
  "revenueRecognisedMinorUnits", "collectedMinorUnits", "refundedMinorUnits",
], count, {
  coachUtilisation: ["attendedHours", "availableCoachHours"], dawnUtilisation: ["dawnHours", "offeredDawn"],
  duskUtilisation: ["duskHours", "offeredDusk"], noShowRate: ["absent", "dueSessions"],
});

