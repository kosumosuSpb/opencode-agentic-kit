export const mutationSources = ["src/core/tasks.ts"];
export const mutationTests = ["tests_ts/tasks.test.ts"];

export default {
  mutate: mutationSources,
  ignorePatterns: ["**", "!package.json", "!src/core/*.ts", ...mutationTests.map((file) => `!${file}`)],
  testRunner: "command",
  commandRunner: { command: `node --test ${mutationTests.join(" ")}` },
  plugins: [],
  coverageAnalysis: "off",
  disableTypeChecks: false,
  concurrency: 2,
  reporters: ["clear-text", "json"],
  jsonReporter: { fileName: "mutation.json" },
};
