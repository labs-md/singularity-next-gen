import { parseArgs } from "node:util";
import { measurements, pairedValues, summarize } from "@singularity/sim";
import { examplePrices, modelDrivers } from "./contact-model";
import { contactMetrics } from "./contact-score";
import { pages, personas } from "./personas";
import { rehearse } from "./rehearsal";

import { maxWorkerTurns } from "../../packages/worker-claude";
import { maxAttemptsPerCall, maxValidatedGenerations } from "../../packages/worker-claude/recordings";

export function recordingBudget(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Supply --max-calls N with a positive integer");
  let used = 0,
    blocked = false;
  return {
    beforeLiveCall() {
      if (used >= limit) {
        blocked = true;
        throw new Error("Recording reached --max-calls " + limit);
      }
      used++;
    },
    get blocked() {
      return blocked;
    },
    get full() {
      return used >= limit;
    },
  };
}

type ArmRow = { not_run?: number };
export function checkCoverage(cases: typeof personas, baseline: ArmRow[], changed?: ArmRow[]) {
  const notRun: { persona: string; arm: string }[] = [];
  const reasons: string[] = [];
  function scored(rows: ArmRow[], arm: string) {
    const ids = [];
    let missing = 0;
    for (const [i, row] of rows.entries()) {
      const p = cases[i];
      if (row.not_run) {
        notRun.push({ persona: p.id, arm });
        missing++;
        if (p.expected === "customer_asked") reasons.push(arm + " omitted customer_asked " + p.id);
      } else ids.push(p.id);
    }
    if (missing > rows.length * 0.02) reasons.push(arm + " exceeds 2% not_run");
    return ids.join(",");
  }
  const before = scored(baseline, "baseline");
  if (changed && scored(changed, "changed") !== before) reasons.push("arms have different scored persona sets");
  const notRunCount = notRun.length;
  if (reasons.length) throw new Error("Rates withheld: " + reasons.join(". ") +
    ". notRun=" + notRunCount + " " + JSON.stringify(notRun));
  return { notRunCount, notRun };
}

export async function pilot(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      "max-calls": { type: "string" },
      record: { type: "boolean" },
      worker: { type: "string", default: "claude" },
      l2: { type: "boolean" },
      compare: { type: "boolean" },
      directory: { type: "string", default: ".scratch/contact-pilot" },
      persona: { type: "string", multiple: true },
      prices: { type: "string" },
      a: { type: "string" },
      b: { type: "string" },
    },
  });
  if (!["claude", "scripted"].includes(values.worker ?? "")) throw new Error("Expected --worker claude or scripted");
  const cases = values.persona
    ? values.persona.map((id) => {
        const p = personas.find((p) => p.id === id);
        if (!p) throw new Error("Unknown persona " + id);
        return p;
      })
    : personas;
  if (new Set(cases).size !== cases.length) throw new Error("Duplicate persona");
  const rates = { ...examplePrices };
  if (values.prices) {
    const numbers = values.prices.split(",").map(Number);
    if (numbers.length !== 4 || numbers.some((n) => !Number.isFinite(n) || n <= 0))
      throw new Error("Expected four positive token prices");
    [rates.input, rates.output, rates.cacheRead, rates.cacheWrite] = numbers;
  }
  const model = values.worker === "claude";
  const budget = values.record ? recordingBudget(Number(values["max-calls"])) : undefined;
  if (values.record) {
    if (!model && !values.l2) throw new Error("Recording needs a model driver");
    if (!values.prices) throw new Error("Supply current --prices input,output,cacheRead,cacheWrite per million tokens");
    const turns =
      cases.reduce((n, p) => n + Math.max(p.faults.includes("change") ? 2 : 1, ...p.asksAt), 0) * (values.compare ? 2 : 1);
    const workerCalls = model ? turns * 2 : 0;
    const customerCalls = values.l2 ? turns : 0;
    const calls = workerCalls + customerCalls;
    const arms = values.compare ? 2 : 1;
    const patientTurns = cases.reduce((sum, p) => sum + p.patience, 0) * arms;
    const workerBound = model ? patientTurns * maxWorkerTurns * maxAttemptsPerCall : 0;
    const customerBound = values.l2 ? patientTurns * maxValidatedGenerations * maxAttemptsPerCall : 0;
    console.log(`Upper bound ${workerBound + customerBound} calls (${workerBound} worker, ${customerBound} L2 customer).`);
    console.log(
      "Estimated " +
        calls +
        ` model calls (${workerCalls} worker, ${customerCalls} L2 customer), $` +
        ((calls * (4000 * rates.input + 500 * rates.output)) / 1e6).toFixed(2) +
        " at 4000 input and 500 output tokens per call. Actual turns, retries, cache and cost vary.",
    );
    if (!process.env.ANTHROPIC_API_KEY) throw new Error("Recording requires a key");
  }
  if ((values.a || values.b) && !values.compare) throw new Error("--a and --b require --compare");
  const { packing, ...withoutPacking } = pages;
  async function bookFrom(file: string | undefined, fallback: Record<string, string>) {
    if (!file) return fallback;
    const book = await Bun.file(file).json();
    if (
      !book ||
      Array.isArray(book) ||
      typeof book !== "object" ||
      Object.values(book).some((v) => typeof v !== "string")
    ) {
      throw new Error("Expected a playbook object mapping topic IDs to page text");
    }
    return book as Record<string, string>;
  }
  const before = await bookFrom(values.a, values.compare ? withoutPacking : pages);
  const after = await bookFrom(values.b, pages);
  const differences: Record<string, number[]> = { solvedRate: [], wrongRate: [] };
  const rows = [],
    changed = [];
  try {
    for (const p of cases) {
      async function arm(book: Record<string, string>) {
        const drivers = modelDrivers(
          {
            mode: values.record ? "record" : "replay",
            directory: values.directory ?? ".scratch/contact-pilot",
            beforeLiveCall: budget?.beforeLiveCall,
          },
          !!values.l2,
          rates,
        );
        return rehearse(p, { ...drivers, worker: model ? drivers.worker : undefined, book });
      }
      // The changed playbook restores the packing page. Each pair uses the same persona and seed.
      const a = await arm(before);
      if (budget?.blocked) break;
      rows.push(a.counts);
      if (values.compare) {
        if (budget?.full) break;
        const b = await arm(after);
        if (budget?.blocked) break;
        changed.push(b.counts);
        if (!a.counts.not_run && !b.counts.not_run) {
          for (const v of pairedValues(a.report.measurements, b.report.measurements)) {
            if (Object.hasOwn(differences, v.name) && v.difference !== null) differences[v.name].push(v.difference);
          }
        }
      }
      if (budget?.full) break;
    }
  } catch (error) {
    if (!budget?.blocked) throw error;
  }
  if (budget?.full) console.log("Recording stopped at --max-calls " + values["max-calls"] + ". Reporting completed arms.");
  const metrics = contactMetrics(cases[0]);
  return {
    ...checkCoverage(cases, rows, values.compare ? changed : undefined),
    baseline: measurements(rows, metrics),
    ...(values.compare && {
      changed: measurements(changed, metrics),
      differences: Object.fromEntries(Object.entries(differences).map(([k, v]) => [k, summarize(v, k)])),
    }),
  };
}
if (import.meta.main) console.log(JSON.stringify(await pilot(process.argv.slice(2)), null, 2));
