import { WorkflowError } from "./errors.ts";

/** Parse JSON without silently accepting conflicting duplicate properties. */
export function parseUniqueJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  const objects: Set<string>[] = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/gsu)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token.endsWith(":")) {
      const key: string = JSON.parse(token.slice(0, -1));
      const current = objects.at(-1);
      if (current?.has(key)) throw new WorkflowError("DUPLICATE_JSON_KEY", `Duplicate JSON property: ${key}`);
      current?.add(key);
    }
  }
  return parsed;
}
