import { canonicalJson, isObject, validate, type Command, type Schema,
  type Worker, type WorkerProposal, type WorkerTask } from "@singularity/kernel";
import { MissingRecording, WorkerFailure } from "../worker-claude/recordings";
import { DailyCallCap } from "../grader-claude";

export type Revision = { id: string; body: string; version: number };
export type Message = { message: string; text: string; direction: string; kind?: string; asked?: boolean };
export interface Conversation {
  id: string;
  asks: number;
  messages: Message[];
}
export type ConversationRow = {
  id: string; asks: number; handledAsks?: number; windowStart?: number;
  messages: (Message & { customerData?: { text: string } })[];
};
export function conversationTask(binding: Omit<WorkerTask<Conversation>, "input">, row: ConversationRow) {
  const messages = row.messages.map(m => ({
    message: m.message, direction: m.direction, text: m.customerData?.text ?? m.text ?? "",
    ...(m.kind && { kind: m.kind }), ...(m.asked !== undefined && { asked: m.asked }),
  }));
  return { ...binding, input: { id: row.id, asks: row.asks - (row.handledAsks ?? 0), messages } };
}
export type WorkerFactory = (pages: Revision[], grants: string[]) => Worker<Conversation>;
export function requestsPerson(text: string) {
  return /\b(person|human|someone on your staff)\b/i.test(text);
}
export function assessments(messages: Message[]) {
  const pending = messages.filter((m) => m.direction === "in" && m.asked === undefined);
  const all = pending.map((m) => ({ message: m.message, asked: requestsPerson(m.text) }));
  const last = all.at(-1);
  if (!last) throw new Error("Missing pending customer message");
  return { ...last, earlier: all.slice(0, -1) };
}
function validProposal(cmd: unknown) {
  if (isObject(cmd) && isObject(cmd.input) && typeof cmd.input.text === "string" && cmd.input.text.length > 4000)
    return false;
  canonicalJson(cmd);
  return isObject(cmd) && Object.keys(cmd).every(k => ["caseId", "type", "input", "expects", "expiresAt"].includes(k)) &&
    typeof cmd.caseId === "string" && !!cmd.caseId.trim() && isObject(cmd.input) &&
    isObject(cmd.expects) && Object.values(cmd.expects).every((v) => Number.isSafeInteger(v) && Number(v) >= 0) &&
    (cmd.type === undefined || typeof cmd.type === "string") &&
    (cmd.expiresAt === undefined || typeof cmd.expiresAt === "string");
}
type Fields = Record<string, unknown>;
type Submit = (type: string, input: Fields, opts: {
  intent: string; expects?: Command["expects"]; task?: Command["task"]; expiresAt?: string;
}) => Promise<unknown>;
function accepted(value: unknown) { return isObject(value) && value.status === "accepted"; }

export async function contactTurn(options: {
  task: WorkerTask<Conversation>; threshold: number; grants: string[]; command: Submit;
  schema: (type: string) => Schema | undefined; requireRecordings?: boolean;
  propose: () => Promise<readonly WorkerProposal[]>; held?: boolean; windowStart?: number;
}) {
  const { task, command, grants } = options;
  const { id, messages, asks } = task.input;
  const latest = assessments(messages);
  const current = new Set(messages.slice(options.windowStart).filter(m => m.direction === "in" && m.asked === undefined)
    .map(m => m.message));
  let reply: Fields | undefined;
  let escalated = false;
  let error = false;
  let unavailable = false;
  function fallback(input: Fields, reason: string) {
    const earlier = Array.isArray(input.earlier) ? input.earlier : [];
    const requested = [input, ...earlier].filter(m => isObject(m) && m.asked === true && current.has(String(m.message)));
    if (asks + requested.length >= options.threshold) return "customer_asked";
    if (options.held) return "quality_hold";
    return reason;
  }
  const intent = task.intent;
  const binding = (caseId: string) => ({ seat: task.seat, type: task.type, caseId });
  async function route(reason: string, assessment: Fields = latest) {
    let classification = assessment;
    if (!reply) {
      const notice = { ...classification, id, kind: "handover", text: "A person will follow up." };
      const result = await command("contact.reply", notice, { intent, task: binding(task.caseId + "-handover") })
        .catch(() => undefined);
      if (accepted(result)) reply = notice;
    }
    if (reply) classification = { message: reply.message, asked: reply.asked };
    const send = (reason: string, fields: Fields) => command("contact.escalate", { ...fields, id, reason }, { intent });
    const source = reply ?? assessment;
    const routed = await send(fallback(source, reason), classification);
    if (!accepted(routed)) {
      const fields = reply ? classification : latest;
      const retry = await send(fallback(reply ?? latest, "no_answer"), fields);
      if (!accepted(retry)) throw new Error("Contact routing refused.");
    }
    escalated = true;
  }
  async function run() {
    let proposals;
    try {
      proposals = await options.propose();
      if (!Array.isArray(proposals) || !Array.from(proposals).every(validProposal)) throw new Error("Invalid proposals");
    } catch (failure) {
      if (options.requireRecordings && failure instanceof MissingRecording) {
        throw new MissingRecording(id + ": " + failure.message);
      }
      if (failure instanceof DailyCallCap) throw failure;
      error = true;
      unavailable = !(failure instanceof WorkerFailure) || ["authentication", "bad_request"].includes(failure.reason);
      await route(failure instanceof WorkerFailure && failure.reason === "refusal" ? "declined" : "no_answer");
      return;
    }
    const outside = proposals.some(p => (!grants.includes(p.type ?? task.type) && p.type !== "contact.escalate") ||
      !isObject(p.input) || p.input.id !== id);
    if (outside) { await route("outside_mandate"); return; }
    try {
      for (const p of proposals) {
        const schema = options.schema(p.type ?? task.type);
        if (!schema) throw new Error("Missing proposal schema.");
        validate(schema, p.input);
      }
    } catch {
      error = true;
      await route("no_answer");
      return;
    }
    const last = proposals.findLastIndex(p => (p.type ?? task.type) === "contact.reply");
    for (const [index, proposal] of proposals.entries()) {
      const type = proposal.type ?? task.type;
      if (type === "contact.reply" && index !== last) continue;
      const input = proposal.input as Fields;
      if (type === "contact.escalate") {
        const { reason, ...fields } = input;
        await route(String(reason), fields);
        return;
      }
      const result = await command(type, input, { intent, expects: proposal.expects, expiresAt: proposal.expiresAt,
        task: binding(JSON.stringify([task.caseId, index])) }).catch(() => undefined);
      if (!accepted(result)) {
        const reason = isObject(result) && result.code === "outside_mandate" ? "outside_mandate" : "no_answer";
        const fields = { message: input.message, asked: input.asked,
          ...(input.earlier !== undefined && { earlier: input.earlier }) };
        const assessment = type === "contact.reply" && input.message === latest.message &&
          typeof input.asked === "boolean" && !latest.asked ? fields : latest;
        await route(reason, assessment);
        return;
      }
      if (type === "contact.reply") reply = input;
    }
    if ((!reply && proposals.length) || reply?.kind === "handover" || reply?.kind === "closing") await route("no_answer");
  }
  await run();
  return { escalated, error, unavailable, reply, routeAfterReply: () => route("no_answer") };
}
