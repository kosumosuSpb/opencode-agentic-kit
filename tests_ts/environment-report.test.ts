import assert from "node:assert/strict";
import test from "node:test";
import { type EnvironmentInspection, renderEnvironment } from "../src/infrastructure/python-environment.ts";

const inspection: EnvironmentInspection = {
  backend: "venv",
  manifests: {},
  python: "/project/.venv/bin/python",
  probe: null,
  uv: null,
  companions: {},
  missing: [],
  dependencyCheck: "passed",
};

test("environment report explicitly identifies detected prerequisite status", () => {
  for (const prepared of [false, true]) {
    assert.match(renderEnvironment(inspection, prepared), /\nENVIRONMENT: OK$/u);
    assert.match(renderEnvironment({ ...inspection, missing: ["ruff"] }, prepared), /\nENVIRONMENT: NOT OK$/u);
  }
});
