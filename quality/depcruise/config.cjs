module.exports = {
  forbidden: [
    { name: "circular", severity: "warn", from: {}, to: { circular: true } },
    { name: "unresolved", severity: "warn", from: {}, to: { couldNotResolve: true } },
    {
      name: "core-to-infrastructure",
      severity: "warn",
      from: { path: "^src/core/" },
      to: { path: "^src/infrastructure/" },
    },
    {
      name: "production-to-tests",
      severity: "warn",
      from: { path: "^src/" },
      to: { path: "^(tests|tests_ts|tests_integration)/" },
    },
  ],
  options: {
    tsConfig: { fileName: "tsconfig.json" },
    tsPreCompilationDeps: true,
    doNotFollow: { path: "(^|/)node_modules/|^bun:" },
    enhancedResolveOptions: { exportsFields: ["exports"], conditionNames: ["import", "bun", "node", "default"] },
  },
};
