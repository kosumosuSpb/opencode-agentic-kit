import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowError } from "../src/core/errors.ts";
import { type IndependentRuntime, IndependentSessions } from "../src/infrastructure/independent-sessions.ts";

for (const code of ["DESIGN_VALIDATION", "REVIEW"]) {
  for (const mode of ["missing", "malformed", "multiple", "provider", "transcript"] as const) {
    test(`${code} preserves the specific failure: ${mode}`, async () => {
      const malformed = new WorkflowError(`${code}_SUBMISSION`, "Malformed structured result");
      const provider = new WorkflowError(`${code}_PROVIDER_ERROR`, "provider.free-limit (HTTP 429)");
      const transcript = new WorkflowError(`${code}_RUNTIME`, "Transcript does not confirm submission");
      const sessions = new IndependentSessions(code, "Independent role", (value) => {
        if (value !== "valid") throw malformed;
        return value;
      });
      let completed = false;
      let aborted: unknown;
      let interrupted = false;
      const runtime: IndependentRuntime<null, string> = {
        create: async () => {},
        run: async (id) => {
          if (mode === "provider") throw provider;
          if (mode === "missing") return;
          try {
            sessions.submit(id, "message", "call", mode === "malformed" ? "invalid" : "valid");
            if (mode === "multiple") sessions.submit(id, "message", "second", "valid");
          } catch {
            // OpenCode records tool failures and may still finish the model turn.
          }
        },
        verify: async () => {
          if (mode === "transcript") throw transcript;
        },
        interrupt: async () => {
          interrupted = true;
        },
      };
      await assert.rejects(
        sessions.run(
          "session",
          null,
          runtime,
          {
            assign: () => {},
            complete: () => {
              completed = true;
            },
            abort: (error) => {
              aborted = error;
            },
          },
          1000,
        ),
        (error: unknown) => {
          if (mode === "malformed") assert.equal(error, malformed);
          else if (mode === "provider") assert.equal(error, provider);
          else if (mode === "transcript") assert.equal(error, transcript);
          else {
            assert.ok(error instanceof WorkflowError);
            assert.equal(error.code, `${code}_SUBMISSION`);
            assert.match(error.message, mode === "missing" ? /did not submit/u : /multiple submissions/u);
          }
          assert.equal(aborted, error);
          return true;
        },
      );
      assert.equal(completed, false);
      assert.equal(interrupted, true);
      assert.equal(sessions.has("session"), false);
      assert.throws(() => sessions.submit("session", "late", "call", "valid"), { code: `${code}_SESSION` });
    });
  }
}
