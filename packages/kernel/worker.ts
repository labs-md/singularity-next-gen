import type { Command } from "./modules";

export type WorkerTask<Input> = NonNullable<Command["task"]> & { intent: string; input: Input };
export type WorkerCard = { who: string; principal: string; space: string; entries: unknown[] };
export type WorkerProposal = Pick<Command, "input" | "expects"> &
  Partial<Pick<Command, "type" | "expiresAt">> & { caseId: string };

export type Worker<Input> = (task: WorkerTask<Input>, card: WorkerCard) =>
  readonly WorkerProposal[] | Promise<readonly WorkerProposal[]>;
