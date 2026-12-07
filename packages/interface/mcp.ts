import { createInterface } from "node:readline";
import { isObject } from "@singularity/kernel";
import type { Caller, Operations } from "./index";
import { configuredCaller, runtime } from "./runtime";

export async function serveMcp(api: Operations, caller: Caller) {
  const error = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  async function dispatch(line: string) {
    let request: unknown;
    try { request = JSON.parse(line); } catch { return error(null, -32700, "Parse error"); }
    if (!isObject(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string" ||
        ("id" in request && typeof request.id !== "number" && typeof request.id !== "string")) {
      return error(null, -32600, "Invalid request");
    }
    const { id, method, params } = request;
    if (id === undefined) return;
    let result: unknown;
    switch (method) {
      case "initialize":
        result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "sng", version: "1" } };
        break;
      case "ping": result = {}; break;
      case "tools/list":
        result = { tools: api.list().map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
        break;
      case "tools/call": {
        if (!isObject(params) || typeof params.name !== "string" || !api.list().some(op => op.name === params.name)) {
          return error(id, -32602, "Expected a known tool name.");
        }
        const args = params.arguments === undefined ? {} : params.arguments;
        if (!isObject(args)) return error(id, -32602, "Expected an arguments object.");
        try {
          const value = await api.call(params.name, args, caller);
          result = { content: [{ type: "text", text: JSON.stringify(value) }], isError: isObject(value) && value.status === "refused" };
        } catch { return error(id, -32603, "Internal error"); }
        break;
      }
      default: return error(id, -32601, "Method not found");
    }
    return { jsonrpc: "2.0", id, result };
  }

  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const response = await dispatch(line);
    if (response) console.log(JSON.stringify(response));
  }
}

if (import.meta.main) {
  const caller = configuredCaller();
  const app = runtime();
  try { await serveMcp(app.api, caller); } finally { app.close(); }
}
