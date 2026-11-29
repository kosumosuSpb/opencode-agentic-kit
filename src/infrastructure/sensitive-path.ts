import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, relative, sep } from "node:path";

const SENSITIVE_NAME =
  /^(?:\.env(?:rc$|[._-]|$)|\.git$|\.agentic$|\.ssh$|\.gnupg$|\.aws$|\.npmrc$|\.pypirc$|\.netrc$|\.docker$|\.kube$|workflow\.sqlite3(?:[-.]|$)|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$))/iu;
const SECRET_TOKEN = /(?:^|[._-])(?:credentials?|secrets?|private[-_]key)(?:[._-]|$)/iu;
const SENSITIVE_EXTENSION = /\.(?:env|pem|key|p12|pfx|jks|keystore|kdbx)$/iu;

export function sensitivePath(path: string): boolean {
  return path.split(sep).some((part, index, parts) => {
    if (part === ".env.example" && index === parts.length - 1) return false;
    return SENSITIVE_NAME.test(part) || SECRET_TOKEN.test(part) || SENSITIVE_EXTENSION.test(part);
  });
}

function insideProject(root: string, path: string): boolean {
  const rel = relative(root, path);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function validPathComponent(path: string, leaf: boolean, allowMissing: boolean): Promise<boolean> {
  try {
    const stat = await lstat(path);
    return leaf ? stat.isFile() && stat.nlink === 1 : stat.isDirectory();
  } catch (error) {
    return allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Only regular single-link files, with real directories for every path component. */
export async function regularProjectFile(root: string, path: string, allowMissing = false): Promise<boolean> {
  if (!insideProject(root, path)) return false;
  for (let current = path; current !== root; current = dirname(current)) {
    if (!(await validPathComponent(current, current === path, allowMissing))) return false;
  }
  return true;
}

export async function readableProjectFile(root: string, path: string): Promise<boolean> {
  return !sensitivePath(relative(root, path)) && (await regularProjectFile(root, path));
}

const MANAGED_DIRECTORY =
  /^(?:specs|plans|quality|runner|\.agentic|\.git|\.opencode|\.agents|\.codex|\.github|target|dist|build|node_modules|\.venv|\.venv-dev)$/iu;
const PYTHON_RUNNER =
  /^(?:(?:ruff|mypy|pytest|_pytest|unittest|coverage|pip)(?:\.py)?|sitecustomize\.py|usercustomize\.py)$/iu;
const CHECK_CONFIGURATION =
  /^(?:AGENTS\.md|SKILL\.md|\.gitignore|\.gitattributes|\.gitmodules|\.ignore|\.coverage.*|uv\.toml|\.python-version|opencode\..*|workflow\.sqlite3.*|pyproject\.toml|uv\.lock|requirements.*\.txt|setup\.(?:cfg|py)|tox\.ini|pytest\.ini|conftest\.py|ruff\.toml|\.ruff\.toml|mypy\.ini|\.coveragerc|package(?:-lock)?\.json|tsconfig.*\.json|biome\.json|.*(?:gate|receipt|evidence)[._-].*)$/iu;

/** Developer grants exclude workflow artifacts and inputs controlling mandatory checks. */
export async function writableProjectFile(root: string, path: string): Promise<boolean> {
  const parts = relative(root, path).split(sep);
  if (sensitivePath(relative(root, path))) return false;
  if (parts.some((part) => MANAGED_DIRECTORY.test(part) || CHECK_CONFIGURATION.test(part) || PYTHON_RUNNER.test(part)))
    return false;
  return await regularProjectFile(root, path, true);
}
