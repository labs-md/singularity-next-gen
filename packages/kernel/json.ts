export function isObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

// Sort object keys recursively, including numeric-looking keys. Preserve array order.
export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();
  function encode(item: unknown): string {
    if (item === null || typeof item === "boolean" || typeof item === "string" ||
        (typeof item === "number" && Number.isFinite(item))) return JSON.stringify(item);
    if (!Array.isArray(item) && !isObject(item)) throw new TypeError("Expected a JSON value");
    if (ancestors.has(item)) throw new TypeError("Circular JSON value");
    ancestors.add(item);
    const parts: string[] = [];
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) parts.push(encode(item[i]));
    } else {
      for (const key of Object.keys(item).sort()) {
        parts.push(JSON.stringify(key) + ":" + encode(item[key]));
      }
    }
    ancestors.delete(item);
    return Array.isArray(item) ? "[" + parts.join(",") + "]" : "{" + parts.join(",") + "}";
  }
  return encode(value);
}

export type Schema =
  | { type: "json" }
  | { type: "string" | "number" | "boolean" }
  | { type: "enum"; values: readonly (string | number | boolean | null)[] }
  | { type: "array"; items: Schema }
  | { type: "object"; properties: Readonly<Record<string, Schema>>; optional?: readonly string[] };

export function validate(schema: Schema, data: unknown, path = "data"): void {
  switch (schema.type) {
    case "json":
      canonicalJson(data);
      return;
    case "object":
      if (isObject(data)) {
        for (const key of Object.keys(data)) {
          if (!Object.hasOwn(schema.properties, key)) throw new TypeError("Unknown field " + path + "." + key);
        }
        for (const [key, field] of Object.entries(schema.properties)) {
          if (!Object.hasOwn(data, key) && schema.optional?.includes(key)) continue;
          validate(field, Object.hasOwn(data, key) ? data[key] : undefined, path + "." + key);
        }
        return;
      }
      break;
    case "array":
      if (Array.isArray(data)) {
        for (let i = 0; i < data.length; i++) validate(schema.items, data[i], path + "[" + i + "]");
        return;
      }
      break;
    case "enum":
      if (schema.values.some(value => value === data)) return;
      break;
    case "number":
      if (typeof data === "number" && Number.isFinite(data)) return;
      break;
    default:
      if (typeof data === schema.type) return;
  }
  throw new TypeError("Expected " + schema.type + " at " + path);
}
