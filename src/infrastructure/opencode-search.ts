import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { WorkflowError } from "../core/errors.ts";
import { discoverProject } from "../core/project.ts";
import { readableProjectFile, sensitivePath } from "./sensitive-path.ts";

const SEARCH_TOOLS = ["glob", "grep"] as const;
type SearchTool = (typeof SEARCH_TOOLS)[number];

export function isSearchTool(tool: string): tool is SearchTool {
  return SEARCH_TOOLS.some((name) => name === tool);
}
type SearchHit = { path: string } | { path: string; line: number; text: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function searchScope(root: string, path: string, tool: SearchTool): Promise<boolean> {
  const rel = relative(root, path);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || sensitivePath(rel)) return false;
  if ((await realpath(path)) !== path) return false;
  if ((await lstat(path)).isDirectory()) return true;
  return tool === "grep" && (await readableProjectFile(root, path));
}

function filePath(entry?: Record<string, unknown>): string | undefined {
  return entry?.type === "file" && typeof entry.path === "string" ? entry.path : undefined;
}

function parseGrepHit(item?: Record<string, unknown>): SearchHit | undefined {
  const path = filePath(record(item?.entry));
  if (path === undefined || typeof item?.line !== "number" || typeof item.text !== "string") return undefined;
  return { path, line: item.line, text: item.text.slice(0, 1500) };
}

function parseHit(tool: SearchTool, raw: unknown): SearchHit | undefined {
  const item = record(raw);
  if (tool === "grep") return parseGrepHit(item);
  const path = filePath(item);
  return path === undefined ? undefined : { path };
}

export async function scopeNativeSearch(tool: SearchTool, directory: string, input: unknown): Promise<unknown> {
  try {
    const args = record(input);
    if (typeof args?.pattern !== "string") throw new Error("Invalid search pattern");
    const { root } = await discoverProject(directory);
    const scope = resolve(directory, typeof args.path === "string" ? args.path : ".");
    if (!(await searchScope(root, scope, tool))) throw new Error("Unsafe search scope");
    const limit = typeof args.limit === "number" ? Math.min(args.limit, 100) : 100;
    return { ...args, path: scope, limit };
  } catch {
    throw new WorkflowError("SEARCH_SCOPE_DENIED", "Search requires a safe path in the current project");
  }
}

/** SDK 2.4.1 returns paths relative to the session directory. Discard rendered content and metadata. */
export async function filterNativeSearch(tool: SearchTool, directory: string, output: unknown): Promise<string> {
  if (!Array.isArray(output)) throw new Error("Unexpected search output");
  const { root } = await discoverProject(directory);
  const matches: SearchHit[] = [];
  for (const raw of output) {
    const hit = parseHit(tool, raw);
    if (!hit) continue;
    const path = resolve(directory, hit.path);
    if (await readableProjectFile(root, path)) {
      matches.push({ ...hit, path });
    }
  }
  return JSON.stringify(matches);
}
