import { sensitivePath } from "./sensitive-path.ts";

type ShellDecision = "safe" | "confirm" | "forbidden";

const RELEASE = [
  /\bgit\b[^\n]*\b(?:commit|push)\b/u,
  /\b(?:uv|npm|pnpm|yarn|cargo|poetry|gem)\b[^\n]*\bpublish\b/u,
  /\btwine\b[^\n]*\bupload\b/u,
  /\b(?:docker|podman)\b[^\n]*\bpush\b/u,
  /\b(?:kubectl|helm|terraform|tofu|ansible-playbook)\b/u,
  /\b(?:deploy|deployment)\b/u,
];
const INLINE_SCRIPT = /\b(?:ba?sh|zsh|fish|python[23]?|node|ruby)\s+-(?:c|e|p)\b/u;
const FILE_BYPASS = /[<>;`|&\n]|\$\(|\b(?:touch|tee|cp|mv|ln|rm|chmod|chown)\b|\b(?:sed|perl)\b[^\n]*\s-\w*i/u;

/** Classification for a future authorized implementation session. It is not a shell sandbox. */
export function classifyShell(command: string): ShellDecision {
  if (FILE_BYPASS.test(command) || INLINE_SCRIPT.test(command)) return "forbidden";
  if (RELEASE.some((pattern) => pattern.test(command))) return "forbidden";
  if (command.split(/[\s'"]+/u).some(sensitivePath)) return "forbidden";
  return command.trim() === "pwd" ? "safe" : "confirm";
}
