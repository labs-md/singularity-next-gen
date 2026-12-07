import type { Schema } from "@singularity/kernel";

export type JsonSchema = Record<string, unknown>;
export const string = { type: "string" };
export const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false });

export function jsonSchema(schema: Schema): JsonSchema {
  switch (schema.type) {
    case "json": return {};
    case "enum": return { enum: schema.values };
    case "array": return { type: "array", items: jsonSchema(schema.items) };
    case "object": return object(Object.fromEntries(Object.entries(schema.properties).map(([key, value]) =>
      [key, jsonSchema(value)])), Object.keys(schema.properties).filter(key => !schema.optional?.includes(key)));
    default: return { type: schema.type };
  }
}

export const refusal = object({ status: { const: "refused" }, code: string, message: string });
export const commandResult = { oneOf: [
  object({ status: { const: "accepted" }, events: { type: "array", items: { type: "object" } } }),
  object({ status: { const: "held" } }), refusal,
] };

export const credentialResult = { oneOf: [
  object({ status: { const: "accepted" }, events: { type: "array", items: { type: "object" } }, token: string }), refusal,
] };

export function commandInput(schema: Schema) {
  return object({
    id: string, intent: { anyOf: [object({ id: string }), { type: "null" }] },
    expects: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
    task: object({ seat: string, type: string, caseId: string }), expiresAt: string, input: jsonSchema(schema),
  }, ["id", "intent", "expects", "input"]);
}
