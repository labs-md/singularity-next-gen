import {
  expired, isObject, mandateUsage, seatUsage, validate,
  type Actor, type Command, type openKernel, type ProjectionQuery, type Schema,
} from "@singularity/kernel";
import { commandInput, commandResult, credentialResult, jsonSchema, object, refusal, type JsonSchema } from "./schema";
import { createDriver, SpaceContext } from "@singularity/context";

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

// Provision a local space before serving authenticated operations.
export function bootstrapSpace(kernel: Kernel, owner: string) { return kernel.bootstrap(owner); }

export function operations(kernel: Kernel, currentIntent?: (caller: Caller) => string | undefined) {
  const context = createDriver(new SpaceContext(kernel));
  type Handler = (input: Record<string, unknown>, caller: Caller) => unknown;
  const table = new Map<string, { operation: Operation; run: Handler }>();
  function add(operation: Operation, run: Handler) {
    if (table.has(operation.name)) throw new Error("Duplicate operation " + operation.name);
    table.set(operation.name, { operation, run });
  }

  for (const [name, schema] of kernel.commands) {
    add({ name, permission: name, description: "Submit the " + name + " command to the kernel.",
      inputSchema: commandInput(schema), outputSchema: name === "credential.issue" ? credentialResult : commandResult }, (args, caller) => {
      const { id, intent, expects, expiresAt, task, input, ...extra } = args;
      if (Object.keys(extra).length || typeof id !== "string" || !isObject(expects) ||
          (intent !== null && (!isObject(intent) || typeof intent.id !== "string" || Object.keys(intent).length !== 1)) ||
          (expiresAt !== undefined && typeof expiresAt !== "string")) return invalid("Invalid command envelope.");
      // A host that binds callers to an intent (a context host) records claims only under that
      // intent. Without a binding, a claim names its intent like any other command.
      if (name === "claim.record" && currentIntent) {
        const denied = kernel.checkPermission(caller.actor, caller.principal, name);
        if (denied) return denied;
        if (!intent || intent.id !== currentIntent(caller)) return invalid("The claim must name the intent this host bound.");
      }
      return kernel.intake({ id, intent: intent as Command["intent"], expects: expects as Command["expects"],
        ...(task === undefined ? {} : { task: task as Command["task"] }), ...(expiresAt === undefined ? {} : { expiresAt }), input, type: name, actor: caller.actor, principal: caller.principal });
    });
  }

  function read(name: string, permission: string, description: string, schema: Schema, value: JsonSchema, run: Handler,
    policy?: ProjectionQuery) {
    add({ name, permission, description, inputSchema: jsonSchema(schema), outputSchema: { oneOf: [object({ value }), refusal] } },
      async (args, caller) => {
        const result = kernel.space.readTransaction(() => {
          const denied = kernel.checkPermission(caller.actor, caller.principal, permission);
          if (denied) return denied;
          try {
            validate(schema, args);
            if (caller.actor.kind === "agent" && policy) {
              const subject = policy.subject?.(args);
              const owner = subject && kernel.modules.find(module => module.name === subject.module);
              if (policy.refuseAgents || (subject && !owner?.agentMayRead?.(
                kernel.space, caller.actor, caller.principal, subject.id))) {
                return { status: "refused", code: "task_restricted", message: "Read unavailable to this agent." };
              }
            }
            return { value: run(args, caller) };
          } catch (error) {
            if (error instanceof TypeError) return invalid(error.message);
            throw error;
          }
        });
        if (!("value" in result)) return result;
        return { value: projectionValue(await result.value) };
      });
  }

  for (const module of kernel.modules) {
    for (const [name, query] of module.queries ?? []) {
      read(name, query.permission, "Read the " + name + " projection.", query.schema, query.outputSchema,
        (args, caller) => query.run(kernel.space, args, caller.actor, caller.principal), query);
    }
  }
  read("context.boot", "context.boot", "Read the caller's boot card.",
    { type: "object", properties: { task: { type: "string" } }, optional: ["task"] }, { type: "object" },
    (args, { actor, principal }) => context.boot({ id: actor.id, principal }, principal, args.task as string | undefined));
  read("context.recall", "context.recall", "Find context the caller can read.",
    { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } }, optional: ["limit"] },
    { type: "array", items: { type: "object" } }, (args, { actor, principal }) => {
      const limit = args.limit as number | undefined;
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) throw new TypeError("Invalid limit.");
      return context.recall({ id: actor.id, principal }, args.query as string, limit);
    });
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
  read("mandate.usage", "mandate.usage", "Read daily usage against each signed limit.", empty, list, () => mandateUsage(kernel.space));
  read("seat.usage", "seat.usage", "Read the daily budget and usage for each seat.", empty, list, () => seatUsage(kernel.space));
  read("gate.held", "gate.held", "List commands still waiting for approval.", empty, list, () => {
    const held = new Map<string, { space: string; spaceId: string; command: Command }>();
    for (const event of kernel.space.read()) {
      if (event.type === "gate.held") {
        const data = event.data as { command: Command; display?: { text: string } };
        held.set(event.stream, { space: event.space, spaceId: kernel.space.id, ...data });
      }
      else if (event.type.startsWith("gate.")) held.delete(event.stream);
    }
    // The same time the kernel uses for its own deadline checks.
    const now = kernel.space.now();
    return Array.from(held.values()).filter(entry => !expired(entry.command, now));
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
