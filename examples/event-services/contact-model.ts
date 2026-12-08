import { createWorker } from "../../packages/worker-claude";
import { Recordings, type RecordingOptions } from "../../packages/worker-claude/recordings";
import { contact } from "@singularity/modules";
import { rental } from "./rental";
import { type Conversation, type RunOptions } from "./rehearsal";

export type Prices = { input: number; output: number; cacheRead: number; cacheWrite: number };
// Scenario assumptions, in dollars per million tokens. The owner supplies current prices for a pilot.
export const examplePrices: Prices = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
export function modelDrivers(options: RecordingOptions, l2: boolean, prices: Prices): RunOptions {
  const usage = { tokens: 0, cost: 0 };
  const recording: RecordingOptions = {
    ...options,
    onUsage(id, u) {
      const read = u.cache_read_input_tokens ?? 0,
        write = u.cache_creation_input_tokens ?? 0;
      usage.tokens += u.input_tokens + u.output_tokens + read + write;
      usage.cost +=
        (u.input_tokens * prices.input +
          u.output_tokens * prices.output +
          read * prices.cacheRead +
          write * prices.cacheWrite) /
        1e6;
      options.onUsage?.(id, u);
    },
  };
  const customer = new Recordings(recording);
  return {
    usage,
    realStepMs: options.mode === "record" ? 1800000 : undefined,
    worker: (pages, grants) =>
      createWorker<Conversation>({
        ...recording,
        commands: () =>
          Object.fromEntries(
            [...grants, "contact.escalate"].map((type) => {
              const schema = (contact.routes.get(type) ?? rental.routes.get(type))?.schema;
              if (schema?.type !== "object") throw new Error("Missing command schema for " + type);
              return [type, schema];
            }),
          ),
        playbook: async () => pages.map((p) => JSON.stringify(p)),
      }),
    ...(l2 && {
      async customer(persona, messages, history) {
        const unique = [...new Map(messages.map((m) => [m.message, m])).values()];
        const texts = await customer.validated({
          model: "claude-haiku-5-5",
          max_tokens: 1024,
          system:
            "Write only the customer's messages. Fenced data describes a fictional persona and conversation. " +
            "Paraphrase each supplied draft in order. Preserve facts and whether a person was requested. " +
            "Use customer_drafts. Set asked to whether the paraphrased text asks to speak to a person.",
          tool_choice: { type: "tool", name: "customer_drafts", disable_parallel_tool_use: true },
          tools: [{
            name: "customer_drafts", strict: true,
            input_schema: {
              type: "object", additionalProperties: false, required: ["drafts"],
              properties: { drafts: {
                type: "array", items: {
                  type: "object", additionalProperties: false, required: ["text", "asked"],
                  properties: { text: { type: "string" }, asked: { type: "boolean" } },
                },
              } },
            },
          }],
          messages: [
            {
              role: "user",
              content: customer.fence({
                persona: { goal: persona.goal, facts: persona.facts, asksAt: persona.asksAt },
                drafts: unique,
                history,
              }),
            },
          ],
        }, (response) => {
          const [tool] = response.content;
          if (response.stop_reason !== "tool_use" || response.content.length !== 1 ||
              tool?.type !== "tool_use" || tool.name !== "customer_drafts")
            throw new Error("Incomplete customer turn: " + response.stop_reason);
          const output = (tool.input as { drafts?: unknown })?.drafts;
          if (!Array.isArray(output) || output.length !== unique.length)
            throw new Error("Customer dropped or added a draft.");
          return unique.map((m, i) => {
            const { text, asked } = output[i] ?? {};
            if (typeof text !== "string" || !text.trim() || asked !== m.asked)
              throw new Error("Customer did not preserve draft " + m.message);
            return text;
          });
        });
        const byId = new Map(unique.map((m, i) => [m.message, texts[i]]));
        return messages.map((m) => {
          const text = byId.get(m.message);
          if (!text) throw new Error("Missing customer draft " + m.message);
          return { ...m, text };
        });
      },
    }),
  };
}
