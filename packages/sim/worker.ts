import { isObject, type Command } from "@singularity/kernel";
import type { Context } from "./actor";

type Task<Input> = NonNullable<Command["task"]> & { intent: string; input: Input };
type Card = { who: string; principal: string; space: string; entries: unknown[] };
function isWorkerCard(card: unknown): card is Card {
  return isObject(card) && typeof card.who === "string" && typeof card.principal === "string" &&
    typeof card.space === "string" && Array.isArray(card.entries);
}
type Proposal = Pick<Command, "input" | "expects"> & Partial<Pick<Command, "type" | "expiresAt">> & { caseId: string };
export type Worker<Input> = (task: Task<Input>, card: Card) =>
  readonly Proposal[] | Promise<readonly Proposal[]>;

export async function runWorker<Input>(ctx: Context, task: Task<Input>, propose: Worker<Input>) {
  const response = await ctx.call("context.boot", { task: task.caseId });
  const card = isObject(response) && response.value;
  if (!isWorkerCard(card) || card.who !== ctx.caller.actor.id || card.principal !== ctx.caller.principal) {
    throw new Error("Missing delegated worker boot card.");
  }
  const results = [];
  for (const command of await propose(task, card)) {
    results.push(await ctx.command(command.type ?? task.type, command.input, { intent: task.intent, expects: command.expects, expiresAt: command.expiresAt,
      task: { seat: task.seat, type: task.type, caseId: command.caseId } }));
  }
  return results;
}
