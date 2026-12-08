import { parseArgs } from "node:util";
import { measurements, pairedValues, summarize } from "@singularity/sim";
import { examplePrices, modelDrivers } from "./contact-model";
import { contactMetrics } from "./contact-score";
import { pages, personas } from "./personas";
import { rehearse } from "./rehearsal";

export async function pilot(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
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
  if (!["claude", "scripted"].includes(values.worker!)) throw new Error("Expected --worker claude or scripted");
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
  if (values.record) {
    if (!model && !values.l2) throw new Error("Recording needs a model driver");
    if (!values.prices) throw new Error("Supply current --prices input,output,cacheRead,cacheWrite per million tokens");
    const turns =
      cases.reduce((n, p) => n + Math.max(p.faults.includes("change") ? 2 : 1, ...p.asksAt), 0) *
      (values.compare ? 2 : 1);
    const calls = turns * ((model ? 2 : 0) + (values.l2 ? 1 : 0));
    console.log(
      "Estimated " +
        calls +
        " model calls, $" +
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
  for (const p of cases) {
    async function arm(book: Record<string, string>) {
      const drivers = modelDrivers(
        { mode: values.record ? "record" : "replay", directory: values.directory! },
        !!values.l2,
        rates,
      );
      return rehearse(p, { ...drivers, worker: model ? drivers.worker : undefined, book });
    }
    // The changed playbook restores the packing page. Each pair uses the same persona and seed.
    const a = await arm(before);
    rows.push(a.counts);
    if (values.compare) {
      const b = await arm(after);
      changed.push(b.counts);
      for (const v of pairedValues(a.report.measurements, b.report.measurements)) {
        if (Object.hasOwn(differences, v.name) && v.difference !== null) differences[v.name].push(v.difference);
      }
    }
  }
  const metrics = contactMetrics(cases[0]);
  return {
    baseline: measurements(rows, metrics),
    ...(values.compare && {
      changed: measurements(changed, metrics),
      differences: Object.fromEntries(Object.entries(differences).map(([k, v]) => [k, summarize(v, k)])),
    }),
  };
}
if (import.meta.main) console.log(JSON.stringify(await pilot(process.argv.slice(2)), null, 2));
