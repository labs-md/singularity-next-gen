import type { Caller } from "@singularity/interface";
import type { Command, Event } from "@singularity/kernel";
import type { personKey } from "./keys";
import type { random } from "./random";
import type { FaultName } from "./world";

export interface Context {
  caller: Caller;
  now(): Date;
  random: ReturnType<typeof random>;
  populationRun: boolean;
  forkId?: string;
  fault(name: FaultName): boolean;
  key?: ReturnType<typeof personKey>;
  after(milliseconds: number, run: Behavior): void;
  call(operation: string, input: unknown): Promise<unknown>;
  command(operation: string, input: unknown, options?: {
    task?: Command["task"]; id?: string; intent?: string; expects?: Record<string, number>; expiresAt?: string;
  }): Promise<unknown>;
}
export type Behavior = (ctx: Context) => void | Promise<void>;
type Kind = Exclude<Caller["actor"]["kind"], "kernel">;
interface BehaviorOptions {
  kind?: Kind;
  principal?: string;
  setup?: Behavior;
  start?: Behavior;
  resume?: Behavior;
  on?: Readonly<Record<string, (ctx: Context, event: Event) => void | Promise<void>>>;
}
export function actor(name: string, options: BehaviorOptions = {}) {
  return { ...options, name };
}
export type SimActor = ReturnType<typeof actor>;

export function population(name: string, options: BehaviorOptions & { count: number; interval: number }): SimActor[] {
  if (!Number.isSafeInteger(options.count) || options.count < 0 ||
      !Number.isSafeInteger(options.interval) || options.interval < 0) throw new Error("Invalid population");
  return Array.from({ length: options.count }, (_, i) => actor(name + "-" + (i + 1), {
    ...options, start(ctx) { if (options.start) ctx.after(i * options.interval, options.start); },
    resume(ctx) {
      const resume = options.resume ?? options.start;
      if (resume) ctx.after(i * options.interval, resume);
    },
  }));
}
