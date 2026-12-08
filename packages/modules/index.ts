import { kernelRecords } from "@singularity/kernel";
import { createDiscussion, type ItemReader } from "./discussion";
import { readPage } from "./knowledge";

export { createDiscussion, matchesAttachment, type ItemReader } from "./discussion";
export const discussion = createDiscussion(new Map<string, ItemReader>([
  ["conversation", (space, id, actor, principal, throughSeq) => {
    const records = kernelRecords(space, { throughSeq });
    const allowed = actor.kind === "person" ? records.personPermits(actor.id, "contact.conversation")
      : !!principal && records.delegationPermits(actor.id, principal, "contact.conversation");
    return allowed && space.readLatest({ throughSeq, stream: "contact:" + id }).some(e => e.type === "contact.received");
  }],
  ["page", (space, id, actor, principal, throughSeq) => !!readPage(space, id, actor, principal, throughSeq)],
  ["task", (space, id, actor, principal, throughSeq) => {
    const records = kernelRecords(space, { throughSeq });
    const identity = records.identity(actor.id);
    if (!identity?.active || identity.kind !== actor.kind) return false;
    const permitted = actor.kind === "person"
      ? (principal === null || principal === actor.id) && records.personPermits(actor.id, "work.tasks")
      : principal !== null && records.delegationPermits(actor.id, principal, "work.tasks");
    return permitted && space.readLatest({ throughSeq, stream: "task:" + id }).some(event =>
      ["task.created", "task.routed", "payment.reviewrouted"].includes(event.type));
  }],
]));

export { contact } from "./contact";
export { crm } from "./crm";
export { erp } from "./erp";
export { work } from "./work";
export { knowledge, pageVisibility, readPage } from "./knowledge";
export { object, record, string } from "./schema";
