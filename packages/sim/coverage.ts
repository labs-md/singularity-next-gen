import type { Line } from "./trace";

export type CoverPoints = Readonly<Record<string, (line: Line) => boolean>>;
export interface Coverage { name: string; hit: boolean }

export function coverage(points: CoverPoints, lines: readonly Line[]): Coverage[] {
  return Object.entries(points).map(([name, observes]) => ({ name, hit: lines.some(observes) }));
}
