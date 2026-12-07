import { isObject, validate, type Actor, type Command, type openKernel, type Schema } from "@singularity/kernel";
import { commandInput, commandResult, credentialResult, jsonSchema, object, refusal, type JsonSchema } from "./schema";

export interface Caller { actor: Actor; principal: string | null }
type Kernel = ReturnType<typeof openKernel>;
export interface Operation {
  name: string;
  description: string;
  permission: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
}
export type Operations = ReturnType<typeof operations>;

function invalid(message: string) { return { status: "refused", code: "invalid_input", message }; }

// Projection reducers may keep indexes in Maps and Sets. Expose their contents as JSON.
function projectionValue(value: unknown): unknown {
  if (value instanceof Map) return Object.fromEntries(Array.from(value, ([key, item]) => [key, projectionValue(item)]));
  if (value instanceof Set || Array.isArray(value)) return Array.from(value, projectionValue);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, projectionValue(item)]));
  return value;
}

export function operations(kernel: Kernel) {
  type Handler = (input: Record<string, unknown>, caller: Caller) => unknown;
  const table = new Map<string, { operation: Operation; run: Handler }>();
  function add(operation: Operation, run: Handler) {
    if (table.has(operation.name)) throw new Error("Duplicate operation " + operation.name);
    table.set(operation.name, { operation, run });
  }

  for (const [name, schema] of kernel.commands) {
    add({ name, permission: name, description: "Submit the " + name + " command to the kernel.",
      inputSchema: commandInput(schema), outputSchema: name === "credential.issue" ? credentialResult : commandResult }, (args, caller) => {
      const { id, intent, expects, expiresAt, input, ...extra } = args;
      if (Object.keys(extra).length || typeof id !== "string" || !isObject(expects) ||
          (intent !== null && (!isObject(intent) || typeof intent.id !== "string" || Object.keys(intent).length !== 1)) ||
          (expiresAt !== undefined && typeof expiresAt !== "string")) return invalid("Invalid command envelope.");
      return kernel.intake({ id, intent: intent as Command["intent"], expects: expects as Command["expects"],
        ...(expiresAt === undefined ? {} : { expiresAt }), input, type: name, actor: caller.actor, principal: caller.principal });
    });
  }

  function read(name: string, permission: string, description: string, schema: Schema, value: JsonSchema, run: Handler) {
    add({ name, permission, description, inputSchema: jsonSchema(schema), outputSchema: { oneOf: [object({ value }), refusal] } },
      (args, caller) => kernel.space.transaction(() => {
        const denied = kernel.checkPermission(caller.actor, caller.principal, permission);
        if (denied) return denied;
        try {
          validate(schema, args);
          return { value: projectionValue(run(args, caller)) };
        } catch (error) {
          if (error instanceof TypeError) return invalid(error.message);
          throw error;
        }
      }));
  }

  for (const module of kernel.modules) {
    for (const [name, query] of module.queries ?? []) {
      read(name, query.permission, "Read the " + name + " projection.", query.schema, query.outputSchema,
        (args, caller) => query.run(kernel.space, args, caller.actor, caller.principal));
    }
  }
  const empty: Schema = { type: "object", properties: {} };
  const list = { type: "array", items: { type: "object" } };
  read("kernel.events", "kernel.events", "Read the full event log after a sequence number.",
    { type: "object", properties: { afterSeq: { type: "number" } }, optional: ["afterSeq"] }, list, args => {
      const afterSeq = (args.afterSeq ?? 0) as number;
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new TypeError("Invalid sequence.");
      return kernel.space.read({ afterSeq });
    });
  read("kernel.verifyLog", "kernel.verifyLog", "Check the event log for a broken hash chain.", empty,
    { oneOf: [object({ ok: { const: true } }), object({ ok: { const: false }, seq: { type: "integer" } })] },
    () => kernel.space.verifyLog());
  read("kernel.catalog", "kernel.catalog", "List the registered event schemas.", empty, list,
    () => kernel.space.catalog.entries().map(({ upcast, ...entry }) => entry));
  read("gate.held", "gate.held", "List commands still waiting for approval.", empty, list, () => {
    const held = new Map<string, unknown>();
    for (const event of kernel.space.read()) {
      if (event.type === "gate.held") held.set(event.stream, { space: event.space, spaceId: kernel.space.id, command: (event.data as { command: Command }).command });
      else if (event.type.startsWith("gate.")) held.delete(event.stream);
    }
    return Array.from(held.values());
  });

  return {
    list: () => Array.from(table.values(), entry => entry.operation),
    async call(name: string, args: unknown, caller: Caller) {
      const entry = table.get(name);
      if (!entry) return { status: "refused", code: "unknown_operation", message: "Unknown operation." };
      if (!isObject(args)) return invalid("Expected an object.");
      return await entry.run(args, caller);
    },
  };
}
