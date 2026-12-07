export type Part = { name: string; status: "PASS" | "FAIL" | "SKIP"; evidence: string; ms: number };

export async function measurePart(name: string, run: () => Promise<string>, skip?: string): Promise<Part> {
  const start = performance.now();
  try {
    const evidence = skip ?? await run();
    return { name, status: skip ? "SKIP" : "PASS", evidence, ms: Math.round(performance.now() - start) };
  } catch (error) {
    return { name, status: "FAIL", evidence: error instanceof Error ? error.message : String(error),
      ms: Math.round(performance.now() - start) };
  }
}

export function summarize(parts: Part[]) {
  return {
    passed: parts.every(part => part.status !== "FAIL"),
    parts,
    text: parts.map(p => `${p.status} ${p.name} (${(p.ms / 1000).toFixed(2)}s) — ${p.evidence}`).join("\n") + "\n",
  };
}
