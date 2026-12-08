import { isObject, type Worker, type WorkerCard, type WorkerTask } from "@singularity/kernel";
import type { Context } from "./actor";

export type { Worker } from "@singularity/kernel";

function isWorkerCard(card: unknown): card is WorkerCard {
  return (
    isObject(card) &&
    typeof card.who === "string" &&
    typeof card.principal === "string" &&
    typeof card.space === "string" &&
    Array.isArray(card.entries)
  );
}
export async function workerCard(ctx: Context, caseId: string) {
  const response = await ctx.call("context.boot", { task: caseId });
  const card = isObject(response) && response.value;
  if (!isWorkerCard(card) || card.who !== ctx.caller.actor.id || card.principal !== ctx.caller.principal) {
    throw new Error("Missing delegated worker boot card.");
  }
  return card;
}
export async function runWorker<Input>(ctx: Context, task: WorkerTask<Input>, propose: Worker<Input>) {
  const card = await workerCard(ctx, task.caseId);
  const results = [];
  for (const command of await propose(task, card)) {
    results.push(
      await ctx.command(command.type ?? task.type, command.input, {
        intent: task.intent,
        expects: command.expects,
        expiresAt: command.expiresAt,
        task: { seat: task.seat, type: task.type, caseId: command.caseId },
      }),
    );
  }
  return results;
}
