import assert from "node:assert/strict";
import test from "node:test";
import { developmentTestEnvironment } from "../development-tests.mjs";

test("missing prerequisites fail with explicit setup and override guidance", () => {
  assert.throws(
    () => developmentTestEnvironment("/missing", {}),
    /DEVELOPMENT_TEST_PREREQUISITES:.*npm run setup:test/su,
  );
  assert.throws(
    () => developmentTestEnvironment("/missing", { AGENTIC_EVIDENCE_PYTHON: "relative" }),
    /must be absolute/u,
  );
  assert.throws(
    () => developmentTestEnvironment("/missing", { AGENTIC_EVIDENCE_PYTHON: "/missing/override" }),
    /\/missing\/override/u,
  );
});

test("explicit prepared interpreter override is used and propagated", () => {
  const env = developmentTestEnvironment();
  assert.equal(developmentTestEnvironment("/missing", env).AGENTIC_EVIDENCE_PYTHON, env.AGENTIC_EVIDENCE_PYTHON);
});
