import { Recordings } from "./recordings";

if (!process.env.ANTHROPIC_API_KEY) {
  console.error("no credential: set ANTHROPIC_API_KEY to run the live check");
  process.exitCode = 1;
} else {
  const recordings = new Recordings({ mode: "record", directory: ".scratch/worker-live/" + crypto.randomUUID(),
    onUsage: (id, usage) => console.log(id, usage) });
  const response = await recordings.call({ model: "claude-haiku-5-5", max_tokens: 64,
    system: [{ type: "text", text: "Answer briefly.", cache_control: { type: "ephemeral" } }],
    tools: [], messages: [{ role: "user", content: "Say ready." }], output_config: { effort: "low" } }, 1);
  console.log(response.stop_reason);
  if (response.stop_reason !== "end_turn") process.exitCode = 1;
}
