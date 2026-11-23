import { WorkflowError } from "./errors.ts";
import type { TddRequest, TddScope, TddStage } from "./tdd.ts";

export function commandWords(input: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let started = false;
  for (const character of input) {
    if (escaped) {
      word += character;
      escaped = false;
      started = true;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      started = true;
      continue;
    }
    if (quote !== null) {
      if (character === quote) quote = null;
      else word += character;
      started = true;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      started = true;
    } else if (/\s/u.test(character)) {
      if (started) {
        words.push(word);
        word = "";
        started = false;
      }
    } else {
      word += character;
      started = true;
    }
  }
  if (quote !== null || escaped) throw new WorkflowError("TDD_USAGE", "Unterminated quote or escape in /tdd command");
  if (started) words.push(word);
  return words;
}

function value(words: string[], index: number, option: string): string {
  const result = words[index + 1];
  if (result === undefined || result.startsWith("--")) {
    throw new WorkflowError("TDD_USAGE", `${option} requires a value`);
  }
  return result;
}

export function parseTddCommand(input: string): TddRequest {
  const words = commandWords(input);
  const separator = words.indexOf("--");
  if (separator < 0 || separator === words.length - 1) {
    throw new WorkflowError(
      "TDD_USAGE",
      "/tdd --cycle <id> --stage <red|green|refactor> --scope <feature|regression> [--expect <text>] -- <test command>",
    );
  }
  let cycleId: string | undefined;
  let stage: TddStage | undefined;
  let scope: TddScope = "feature";
  let expectedFailure: string | undefined;
  let timeoutMs: number | undefined;
  for (let index = 0; index < separator; index += 2) {
    const option = words[index];
    const optionValue = value(words, index, option ?? "option");
    if (option === "--cycle") cycleId = optionValue;
    else if (option === "--stage" && ["red", "green", "refactor"].includes(optionValue))
      stage = optionValue as TddStage;
    else if (option === "--scope" && ["feature", "regression"].includes(optionValue)) scope = optionValue as TddScope;
    else if (option === "--expect") expectedFailure = optionValue;
    else if (option === "--timeout-ms" && /^[1-9][0-9]{0,5}$/u.test(optionValue)) {
      timeoutMs = Number(optionValue);
      if (timeoutMs > 600_000) throw new WorkflowError("TDD_USAGE", "--timeout-ms cannot exceed 600000");
    } else throw new WorkflowError("TDD_USAGE", `Unknown or invalid /tdd option: ${option}`);
  }
  if (cycleId === undefined || stage === undefined) {
    throw new WorkflowError("TDD_USAGE", "/tdd requires --cycle and a valid --stage");
  }
  return {
    cycleId,
    stage,
    scope,
    command: words.slice(separator + 1),
    ...(expectedFailure === undefined ? {} : { expectedFailure }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}
