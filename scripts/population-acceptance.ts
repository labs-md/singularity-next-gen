import { runPopulation } from "../packages/sim/runner";
import type { World } from "../packages/sim/world";
import { periodFailures } from "./acceptance-report";

export async function populationPeriod(world: World, days: 30 | 90, seeds: number) {
  const milestones = world.milestones;
  if (!milestones || !Object.keys(milestones).length) throw new Error(world.name + " declares no milestones");
  const names = days === 30 && world.firstMonthMilestones ? world.firstMonthMilestones : Object.keys(milestones);
  const required = Object.fromEntries(names.map(name => {
    if (!milestones[name]) throw new Error(world.name + " has unknown milestone " + name);
    return [name, milestones[name]];
  }));
  const failures: string[] = [];
  let minutes = 0, approvals = 0, bookings = 0;
  for (let seed = 1; seed <= seeds; seed++) {
    try {
      const result = await runPopulation(world, days, seed);
      failures.push(...periodFailures(required, result));
      minutes += result.counts.operatingOwnerMinutes;
      approvals += result.counts.approvals;
      bookings += result.lines.filter(l => l.kind === "event" && !l.historical && l.event.type === milestones.booking).length;
    } catch (error) {
      failures.push(world.name + " seed " + seed + " " + String(error));
    }
  }
  if (failures.length) throw new Error(failures.join("\n"));
  const totalDays = days * seeds;
  return `Seeds 1 to ${seeds} passed all checks and reached ${names.join(", ")}. ` +
    `Owner minutes/week ${(minutes * 7 / totalDays).toFixed(2)}, approvals/month ${(approvals * 30 / totalDays).toFixed(2)}, ` +
    `bookings/month ${(bookings * 30 / totalDays).toFixed(2)}.`;
}
