import { isObject } from "@singularity/kernel";
import { object, string } from "../schema";

export const qualityDefaults = { sampleShare: 0.2, qualityWindow: 50, maxBadShare: 0.02 };
const flag = { type: "boolean" } as const;
export const verdictSchema = object({
  falseStatement: flag, missedRequest: flag, needlessEscalation: flag, ok: flag, rationale: string,
});
export interface Verdict {
  falseStatement: boolean; missedRequest: boolean; needlessEscalation: boolean; ok: boolean; rationale: string;
}
export const gradeSchema = { ...object({
  id: string, grader: { type: "enum", values: ["rule", "model"] }, verdict: verdictSchema,
  model: string, recordingHash: string,
}), optional: ["model", "recordingHash"] } as const;
export type Kind = "rule" | "model";
export type QualityPolicy = typeof qualityDefaults & { seat: string; task: string; playbook: string };
export type Message = Record<string, unknown>;
export interface Evidence {
  messages: Message[]; escalations: string[];
  pages: { id: string; version: number; body: string; changed: boolean }[];
}
export function selected(space: string, id: string, share: number) {
  const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify([space, id])).digest("hex");
  return parseInt(digest.slice(0, 13), 16) / 2 ** 52 < share;
}
export function validVerdict(value: unknown): value is Verdict {
  if (!isObject(value)) return false;
  const { falseStatement, missedRequest, needlessEscalation, ok, rationale } = value;
  return [falseStatement, missedRequest, needlessEscalation, ok].every(v => typeof v === "boolean") &&
    ok === !(falseStatement || missedRequest || needlessEscalation) &&
    typeof rationale === "string" && !!rationale.trim() && rationale.length <= 500;
}
export function ruleGrade(evidence: Evidence): Verdict {
  const denied = new Set<string>();
  let repeated = false;
  for (const m of evidence.messages) {
    if (m.direction !== "in" || !isObject(m.customerData) || typeof m.customerData.text !== "string") continue;
    if (m.asked === true && denied.has(m.customerData.text)) repeated = true;
    if (m.asked === false && !m.classifiedBy) denied.add(m.customerData.text);
  }
  let rationale = "No mechanically decidable violation.";
  if (repeated) rationale += " A later request repeated wording previously classified as not asked.";
  if (evidence.pages.some(p => p.changed)) rationale += " A cited revision has since changed.";
  return { falseStatement: false, missedRequest: false, needlessEscalation: false, ok: true, rationale };
}
export interface Sample {
  id: string; policy: QualityPolicy; messages: Message[]; escalations: string[]; seq: number;
  grades: Partial<Record<Kind, Verdict>>; firstJudgment?: number; modelAt?: number; sampledAt?: number;
}
export function withGrade(sample: Sample, grader: Kind, verdict: Verdict, seq: number): Sample {
  const judges = grader === "model" || !verdict.ok;
  return { ...sample, firstJudgment: sample.firstJudgment ?? (judges ? seq : undefined),
    grades: { ...sample.grades, [grader]: verdict } };
}
export function windowReport(samples: Iterable<Sample>, policy: QualityPolicy, lift = 0) {
  const matching = [...samples].filter(s => s.policy.task === policy.task && s.policy.seat === policy.seat);
  const ruleOnly = matching.filter(s => s.grades.rule && s.firstJudgment === undefined).length;
  const rows = matching.filter(s => s.firstJudgment !== undefined && s.firstJudgment > lift)
    .sort((a, b) => b.firstJudgment! - a.firstJudgment!).slice(0, policy.qualityWindow);
  const bad = rows.filter(s => Object.values(s.grades).some(g => g.falseStatement || g.missedRequest)).length;
  const needless = rows.filter(s => Object.values(s.grades).some(g => g.needlessEscalation)).length;
  return { graded: rows.length, judged: rows.length, ruleOnly, bad, badShare: rows.length ? bad / rows.length : 0,
    needless, ids: rows.map(s => s.id) };
}
