import type { Line } from "./trace";

export type CoverPoints = Readonly<Record<string, ((line: Line) => boolean) | {
  inspect(lines: readonly Line[]): boolean;
}>>;
export interface Coverage { name: string; hit: boolean }

export function coverage(points: CoverPoints, lines: readonly Line[]): Coverage[] {
  return Object.entries(points).map(([name, point]) => ({
    name, hit: typeof point === "function" ? lines.some(point) : point.inspect(lines),
  }));
}
