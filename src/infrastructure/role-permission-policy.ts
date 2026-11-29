import { resolve } from "node:path";
import { FSUtil } from "@opencode/util/fs-util";
import { Patch } from "@opencode/util/patch";
import { DESIGN_SUBMIT } from "../core/design-validation.ts";
import { discoverProject } from "../core/project.ts";
import { REVIEW_TOOLS } from "./review-session.ts";
import { readableProjectFile, regularProjectFile, writableProjectFile } from "./sensitive-path.ts";
import { IMPLEMENTATION_TOOLS } from "./workflow-sessions.ts";

export const ROLES = ["architect", "developer", "reviewer"] as const;
export type Role = (typeof ROLES)[number];
type Effect = "allow" | "ask" | "deny";
interface Rule {
  action: string;
  resource: string;
  effect: Effect;
}

const HUMAN_ACTIONS = ["agentic.approve", "agentic.accept", "agentic.environment.prepare"];
const READ_ACTIONS = ["read", "glob", "grep", "question"];
const DRAFT_PATTERNS = [".agentic/tasks/*/drafts/spec.md", ".agentic/tasks/*/drafts/plan.md"];

function rule(action: string, effect: Effect, resource = "*"): Rule {
  return { action, resource, effect };
}

export function isRole(value: unknown): value is Role {
  return ROLES.some((role) => role === value);
}

export function rolePermissions(role: Role): Rule[] {
  if (role === "reviewer") return [rule("*", "deny"), ...[...REVIEW_TOOLS].map((action) => rule(action, "allow"))];
  const rules = [
    rule("*", "deny"),
    ...READ_ACTIONS.map((action) => rule(action, "allow")),
    ...HUMAN_ACTIONS.map((action) => rule(action, "ask")),
  ];
  if (role === "developer")
    return [
      ...rules,
      rule("skill", "allow", "ub-mode"),
      rule("edit", "allow"),
      ...[...IMPLEMENTATION_TOOLS].map((name) => rule(name, "allow")),
    ];
  rules.push(rule(DESIGN_SUBMIT, "allow"));
  for (const pattern of DRAFT_PATTERNS) {
    rules.push(rule("edit", "allow", pattern), rule("edit", "allow", `*/${pattern}`));
  }
  return rules;
}

export function permitsTool(role: Role, tool: string): boolean {
  if (role === "reviewer") return REVIEW_TOOLS.has(tool);
  if (READ_ACTIONS.includes(tool)) return true;
  return role === "architect"
    ? [DESIGN_SUBMIT, "write", "edit", "patch"].includes(tool)
    : ["skill", "write", "edit", "patch"].includes(tool) || IMPLEMENTATION_TOOLS.has(tool);
}

function writablePatchHunk(hunk: Patch.Hunk): boolean {
  return hunk.type !== "delete" && !(hunk.type === "update" && hunk.movePath !== undefined);
}

function localPatchPath(path: string): boolean {
  // Native FileAccess can also interpret home and machine paths.
  return !/[:\\]/u.test(path) && !path.startsWith("~");
}

type Drafts = { root: string; paths: readonly string[]; stillBound: () => boolean };
type Implementation = { root: string; stillBound: () => boolean; protectedPaths?: readonly string[] };
interface Evaluation {
  sessionID: string;
  action: string;
  agent?: string | undefined;
  resources: readonly string[];
  source?: unknown;
}

function skillAllowed(role: Role, resources: readonly string[]): boolean {
  return role === "developer" && resources.length > 0 && resources.every((id) => id === "ub-mode");
}

function editAllowed(role: Role, agent?: string): boolean {
  return (role === "architect" || role === "developer") && (agent === undefined || agent === role);
}

async function fileAllowed(root: string, path: string, action: "read" | "edit", drafts?: Drafts): Promise<boolean> {
  if (drafts?.paths.includes(path)) return await regularProjectFile(root, path, action === "edit");
  return action === "read" && (await readableProjectFile(root, path));
}

export class RolePermissionPolicy {
  readonly #drafts: (sessionID: string) => Promise<Drafts | undefined>;
  readonly #implementation: (sessionID: string) => Promise<Implementation | undefined>;

  constructor(
    drafts: (sessionID: string) => Promise<Drafts | undefined>,
    implementation: (sessionID: string) => Promise<Implementation | undefined> = async () => undefined,
  ) {
    this.#drafts = drafts;
    this.#implementation = implementation;
  }

  async implementationGranted(sessionID: string): Promise<boolean> {
    const grant = await this.#implementation(sessionID);
    return grant?.stillBound() ?? false;
  }

  async permitsImplementationPatch(
    sessionID: string,
    agent: string,
    directory: string,
    input: unknown,
  ): Promise<boolean> {
    const patchText = (input as { patchText?: unknown } | null | undefined)?.patchText;
    if (typeof patchText !== "string") return false;
    const parsed = Patch.parse(patchText);
    if (parsed._tag === "Failure") return false;
    const resources = parsed.success.flatMap((hunk) =>
      hunk.type === "update" && hunk.movePath !== undefined ? [hunk.path, hunk.movePath] : [hunk.path],
    );
    if (!resources.every(localPatchPath)) return false;
    return (await this.evaluate("developer", { action: "edit", sessionID, agent, resources }, directory)) === "allow";
  }

  async permitsDraftPatch(sessionID: string, agent: string, directory: string, input: unknown): Promise<boolean> {
    const patchText = (input as { patchText?: unknown } | null | undefined)?.patchText;
    if (typeof patchText !== "string") return false;
    const parsed = Patch.parse(patchText);
    if (parsed._tag === "Failure" || !parsed.success.every(writablePatchHunk)) return false;
    const resources = parsed.success.map(({ path }) => FSUtil.windowsPath(path));
    if (!resources.every(localPatchPath)) return false;
    return (await this.evaluate("architect", { action: "edit", sessionID, agent, resources }, directory)) === "allow";
  }

  async evaluate(role: Role, evaluation: Evaluation, directory: string): Promise<Effect> {
    const { action, source } = evaluation;
    if (role === "reviewer") return REVIEW_TOOLS.has(action) ? "allow" : "deny";
    if (HUMAN_ACTIONS.includes(action)) return source === undefined ? "ask" : "deny";
    if (IMPLEMENTATION_TOOLS.has(action))
      return role === "developer" && (await this.implementationGranted(evaluation.sessionID)) ? "allow" : "deny";
    return await this.#projectAction(role, evaluation, directory);
  }

  async #projectAction(role: Role, evaluation: Evaluation, directory: string): Promise<Effect> {
    const { sessionID, action, agent, resources } = evaluation;
    switch (action) {
      case DESIGN_SUBMIT:
        return role === "architect" ? "allow" : "deny";
      case "skill":
        return skillAllowed(role, resources) ? "allow" : "deny";
      case "read":
        return await this.#files(role, sessionID, "read", resources, directory);
      case "edit":
        if (!editAllowed(role, agent)) return "deny";
        return await this.#files(role, sessionID, "edit", resources, directory);
      default:
        return READ_ACTIONS.includes(action) ? "allow" : "deny";
    }
  }

  async #files(
    role: Role,
    sessionID: string,
    action: "read" | "edit",
    resources: readonly string[],
    directory: string,
  ): Promise<Effect> {
    if (resources.length === 0) return "deny";
    try {
      if (role === "developer" && action === "edit")
        return await this.#implementationFiles(sessionID, resources, directory);
      return await this.#projectFiles(role, sessionID, action, resources, directory);
    } catch {
      return "deny";
    }
  }

  async #projectFiles(
    role: Role,
    sessionID: string,
    action: "read" | "edit",
    resources: readonly string[],
    directory: string,
  ): Promise<Effect> {
    const drafts = role === "architect" ? await this.#drafts(sessionID) : undefined;
    const root = drafts?.root ?? (await discoverProject(directory)).root;
    const paths = resources.map((resource) => resolve(directory, resource));
    const results = await Promise.all(paths.map((path) => fileAllowed(root, path, action, drafts)));
    if (!results.every(Boolean)) return "deny";
    if (drafts && paths.some((path) => drafts.paths.includes(path)) && !drafts.stillBound()) return "deny";
    return "allow";
  }

  async #implementationFiles(sessionID: string, resources: readonly string[], directory: string): Promise<Effect> {
    const grant = await this.#implementation(sessionID);
    if (!grant || resources.some((path) => !localPatchPath(path) || path.split("/").includes(".."))) return "deny";
    const paths = resources.map((path) => resolve(directory, path));
    if (paths.some((path) => grant.protectedPaths?.includes(path))) return "deny";
    const results = await Promise.all(paths.map((path) => writableProjectFile(grant.root, path)));
    return results.every(Boolean) && grant.stillBound() ? "allow" : "deny";
  }
}
