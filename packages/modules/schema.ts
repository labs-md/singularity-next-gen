import type { Schema } from "@singularity/kernel";

export const string = { type: "string" } as const;
export const strings = { type: "array", items: string } as const;

export function object<const P extends Record<string, Schema>>(properties: P) {
  return { type: "object", properties } as const;
}

export function record(type: string, stream: string, data: unknown) {
  return { events: [{ type, stream, data, v: 1 }] };
}
