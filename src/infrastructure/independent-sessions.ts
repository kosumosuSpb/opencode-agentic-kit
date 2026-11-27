import { WorkflowError } from "../core/errors.ts";

export interface Submission<Result> {
  messageId: string;
  callId: string;
  result: Result;
}

export interface IndependentRuntime<Context, Result> {
  create(id: string, context: Context): Promise<void>;
  run(id: string, context: Context): Promise<void>;
  verify(id: string, submission: Submission<Result>): Promise<void>;
  interrupt(id: string): Promise<void>;
}

interface ActiveSubmission<Context, Result> {
  context: Context;
  accepting: boolean;
  invalid?: { error: unknown };
  submission?: Submission<Result>;
}

/** Owns ephemeral capabilities for a single confirmed submission per independent session. */
export class IndependentSessions<Context, Result> {
  readonly #label: string;
  readonly #code: string;
  readonly #validate: (value: unknown, context: Context) => Result;

  constructor(code: string, label: string, validate: (value: unknown, context: Context) => Result) {
    this.#code = code;
    this.#label = label;
    this.#validate = validate;
  }

  readonly #active = new Map<string, ActiveSubmission<Context, Result>>();

  has(id: string): boolean {
    return this.#active.has(id);
  }

  accepts(id: string): boolean {
    return this.#active.get(id)?.accepting === true;
  }

  submit(id: string, messageId: string, callId: string, value: unknown): void {
    const active = this.#active.get(id);
    if (!active?.accepting) throw this.#error("SESSION", "has no active assigned session");
    if (active.submission !== undefined || active.invalid) {
      const error = this.#error("SUBMISSION", "received multiple submissions; exactly one is permitted");
      active.invalid = { error };
      throw error;
    }
    try {
      active.submission = { messageId, callId, result: this.#validate(value, active.context) };
    } catch (error) {
      active.invalid = { error };
      throw error;
    }
  }

  #error(reason: string, message: string): WorkflowError {
    return new WorkflowError(`${this.#code}_${reason}`, `${this.#label} ${message}`);
  }

  async run<Outcome>(
    id: string,
    context: Context,
    runtime: IndependentRuntime<Context, Result>,
    lifecycle: {
      assign: () => void;
      complete: (result: Result, assertActive: () => void) => Promise<Outcome> | Outcome;
      abort: (error: unknown) => void;
    },
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Outcome> {
    const active: ActiveSubmission<Context, Result> = { context, accepting: false };
    this.#active.set(id, active);
    const deadline = Date.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(this.#error("TIMEOUT", "exceeded the deadline")), timeoutMs);
      cancel = () => reject(this.#error("CANCELLED", "was cancelled"));
      signal?.addEventListener("abort", cancel, { once: true });
    });
    const assertActive = () => {
      if (signal?.aborted) throw this.#error("CANCELLED", "was cancelled");
      if (Date.now() >= deadline) throw this.#error("TIMEOUT", "exceeded the deadline");
    };
    try {
      assertActive();
      const creation = runtime.create(id, context);
      // If creation returns after the deadline, clean up the late session as well.
      void creation
        .then(async () => {
          if (!this.#active.has(id)) await runtime.interrupt(id);
        })
        .catch(() => {});
      await Promise.race([creation, timeout]);
      assertActive();
      lifecycle.assign();
      active.accepting = true;
      await Promise.race([runtime.run(id, context), timeout]);
      active.accepting = false;
      assertActive();
      if (active.invalid) throw active.invalid.error;
      const submission = active.submission;
      if (submission === undefined) {
        throw this.#error("SUBMISSION", "did not submit a structured result");
      }
      await Promise.race([runtime.verify(id, submission), timeout]);
      assertActive();
      // Do not race the durable write against a timer: a successful commit must not be reported as aborted.
      return await lifecycle.complete(submission.result, assertActive);
    } catch (error) {
      active.accepting = false;
      this.#active.delete(id);
      try {
        lifecycle.abort(error);
      } finally {
        // A failed/unknown interrupt cannot revive the revoked submission capability.
        void runtime.interrupt(id).catch(() => {});
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (cancel) signal?.removeEventListener("abort", cancel);
      this.#active.delete(id);
    }
  }
}
