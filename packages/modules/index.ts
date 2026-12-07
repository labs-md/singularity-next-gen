import { kernelRecords } from "@singularity/kernel";
import { createDiscussion, type ItemReader } from "./discussion";
import { readPage } from "./knowledge";

export { createDiscussion, matchesAttachment, type ItemReader } from "./discussion";
export const discussion = createDiscussion(new Map<string, ItemReader>([
  ["page", (space, id, actor, principal) => !!readPage(space, id, actor, principal)],
  ["task", (space, id, actor, principal) => {
    const records = kernelRecords(space);
    const identity = records.identity(actor.id);
    if (!identity?.active || identity.kind !== actor.kind) return false;
    const permitted = actor.kind === "person"
      ? (principal === null || principal === actor.id) && records.personPermits(actor.id, "work.tasks")
      : principal !== null && records.delegationPermits(actor.id, principal, "work.tasks");
    return permitted && space.readLatest({ stream: "task:" + id }).some(event => event.type === "task.created");
  }],
]));

export { crm } from "./crm";
export { erp } from "./erp";
export { work } from "./work";
export { knowledge, pageVisibility, readPage } from "./knowledge";
export { object, record, string } from "./schema";
