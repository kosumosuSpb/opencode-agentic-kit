export interface WorkflowErrorRecord {
  code: string;
  message: string;
  details?: Readonly<Record<string, unknown>>;
}

/** A stable boundary error that adapters can render without parsing prose. */
export class WorkflowError extends Error {
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: string, message: string, details?: Readonly<Record<string, unknown>>, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "WorkflowError";
    this.code = code;
    this.details = details;
  }

  toJSON(): WorkflowErrorRecord {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details };
  }
}

export function describeError(error: unknown): string {
  if (error instanceof WorkflowError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

export function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function isProcessCleanupUnconfirmed(error: unknown): error is WorkflowError {
  return (
    error instanceof WorkflowError &&
    (error.code === "PROCESS_GROUP_OWNERSHIP_UNCERTAIN" ||
      error.code === "PROCESS_GROUP_TERMINATION_FAILED" ||
      error.code === "PROCESS_GROUP_CLEANUP_FAILED")
  );
}
