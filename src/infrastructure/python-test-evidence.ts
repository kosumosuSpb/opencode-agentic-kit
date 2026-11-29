import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isProcessCleanupUnconfirmed } from "../core/errors.ts";
import type { ProcessExecution, ProcessExecutionOptions, ProcessExecutorContract } from "../core/tdd.ts";
import { invalidTestEvidence, parseTestReport, type TestEvidence, testEvidenceDigest } from "../core/test-evidence.ts";
import { projectFilePaths } from "./git.ts";
import { regularProjectFile } from "./sensitive-path.ts";

const PYTHON_TEST_ADAPTER = fileURLToPath(new URL("../../adapters/python/agentic_test.py", import.meta.url));

/** Test and Quality execution must never implicitly sync or download Python. */
export function uvRunPrefix(uv: string, root: string): [string, ...string[]] {
  return [
    uv,
    "run",
    "--project",
    root,
    "--locked",
    "--no-sync",
    "--no-python-downloads",
    "--no-active",
    "--no-env-file",
  ];
}

function runnerOffset(command: readonly string[]): number {
  const [executable, action, , root] = command;
  if (action !== "run" || !executable || !root) return 0;
  const prefix = uvRunPrefix(executable, root);
  return prefix.every((part, index) => command[index] === part) ? prefix.length : 0;
}

function isWheelSmoke(flag?: string, target?: string, script?: string): boolean {
  return flag === "-I" && target === "-c" && script?.startsWith("# AGENTIC_WHEEL_TEST_BRIDGE_V1\n") === true;
}

function invocation(
  command: readonly string[],
): { prefix: string[]; framework: "pytest" | "unittest"; args: string[]; wheel?: boolean } | undefined {
  const offset = runnerOffset(command);
  const [executable, flag, target, script] = command.slice(offset);
  if (!executable) return undefined;
  if (["pytest", "py.test"].includes(basename(executable))) {
    const python = offset === 0 ? join(dirname(executable), "python") : "python";
    return { prefix: [...command.slice(0, offset), python], framework: "pytest", args: command.slice(offset + 1) };
  }
  if (flag === "-m" && (target === "pytest" || target === "unittest")) {
    return { prefix: command.slice(0, offset + 1), framework: target, args: command.slice(offset + 3) };
  }
  if (isWheelSmoke(flag, target, script)) {
    return { prefix: [...command], framework: "pytest", args: [], wheel: true };
  }
  return undefined;
}

async function readReport(path: string, runId: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024)
      return invalidTestEvidence("Invalid test report artifact");
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) return invalidTestEvidence("Test report changed while reading");
    return parseTestReport(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead)), runId);
  } finally {
    await handle.close();
  }
}

async function executeTest(
  executor: ProcessExecutorContract,
  command: readonly string[],
  options: ProcessExecutionOptions,
  run: NonNullable<ReturnType<typeof invocation>>,
): Promise<ProcessExecution> {
  const scratch = await mkdtemp(join(tmpdir(), "agentic-test-report-"));
  const runId = randomUUID();
  const destination = join(scratch, "report.json");
  const executedCommand = run.wheel
    ? [...command, PYTHON_TEST_ADAPTER, destination, runId]
    : [...run.prefix, PYTHON_TEST_ADAPTER, run.framework, destination, runId, ...run.args];
  let removeScratch = true;
  try {
    const root = options.testInventory?.root ?? options.cwd;
    const inventory = options.testInventory?.files ?? (await projectFilePaths(root));
    const result = await executor.execute(executedCommand, options);
    const returned = { ...result, command: [...command] };
    if (result.termination !== "exit") return returned;
    return await observeReport(returned, options, { root, inventory, run, runId, destination, executedCommand });
  } catch (error) {
    removeScratch = !isProcessCleanupUnconfirmed(error);
    throw error;
  } finally {
    if (removeScratch) await rm(scratch, { recursive: true, force: true });
  }
}

async function observeReport(
  returned: ProcessExecution,
  options: ProcessExecutionOptions,
  context: {
    root: string;
    inventory: string[];
    run: NonNullable<ReturnType<typeof invocation>>;
    runId: string;
    destination: string;
    executedCommand: string[];
  },
): Promise<ProcessExecution> {
  const { root, inventory, run, runId, destination, executedCommand } = context;
  try {
    const report = await readReport(destination, runId).catch((error: unknown) =>
      invalidTestEvidence(`Cannot read test report: ${error instanceof Error ? error.message : String(error)}`),
    );
    if (report.framework !== run.framework) return invalidTestEvidence("Test framework mismatch");
    await assertReportFiles(report, root);
    const content: Omit<TestEvidence, "sha256"> = {
      report,
      binding: options.testRun ?? invalidTestEvidence("Test execution binding required"),
      root,
      files: inventory,
      originalCommand: options.originalCommand ?? returned.command,
      command: returned.command,
      executedCommand,
      process: {
        exitCode: returned.exitCode,
        signal: returned.signal,
        termination: returned.termination,
        outputSha256: returned.outputSha256,
      },
    };
    return { ...returned, testEvidence: { ...content, sha256: testEvidenceDigest(content) } };
  } catch (error) {
    return { ...returned, testEvidenceFailure: error instanceof Error ? error.message : String(error) };
  }
}

async function assertReportFiles(report: Awaited<ReturnType<typeof readReport>>, root: string): Promise<void> {
  for (const item of report.errors.length ? [] : report.collected) {
    if (item.file !== null && !(await regularProjectFile(root, item.file)))
      invalidTestEvidence("Unsafe collected test file");
  }
}

/** Shared by TDD and every Python Quality test check; version/help probes stay ordinary processes. */
export function structuredPythonExecutor(executor: ProcessExecutorContract): ProcessExecutorContract {
  return {
    execute: async (command, options) => {
      const run = invocation(command);
      if (!run || run.args.some((arg) => ["--version", "-V", "--help", "-h"].includes(arg)))
        return await executor.execute(command, options);
      return await executeTest(executor, command, options, run);
    },
  };
}
