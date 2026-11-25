import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { assertScope, readJsonReport } from "./tool.mjs";

export async function validatePackage({ root, artifact, manifest, sources, openCode, env, run }) {
  const packed = await run("package-pack", [
    "npm",
    "pack",
    "--ignore-scripts",
    "--json",
    "--pack-destination",
    artifact,
  ]);
  const entries = JSON.parse(packed.stdout);
  const record = entries?.[0];
  if (
    !Array.isArray(entries) ||
    entries.length !== 1 ||
    record?.name !== manifest.name ||
    record?.version !== manifest.version ||
    typeof record?.filename !== "string" ||
    basename(record.filename) !== record.filename ||
    !Array.isArray(record.files)
  ) {
    throw new Error("Invalid npm package report");
  }
  const paths = record.files.map((file) => file.path);
  assertScope(
    "Packed production source",
    paths.filter((file) => file.startsWith("src/")),
    sources,
  );
  const install = join(artifact, "package-validation");
  mkdirSync(install);
  // A package scope here prevents the checkout's self-reference from winning resolution.
  writeFileSync(join(install, "package.json"), JSON.stringify({ private: true, type: "module" }));
  await run("package-extract", ["tar", "-xzf", join(artifact, record.filename), "-C", install]);
  const packedRoot = join(install, "package");
  const packaged = readJsonReport(join(packedRoot, "package.json"));
  if (
    packaged.type !== "module" ||
    packaged.exports?.["."] !== manifest.exports?.["."] ||
    !sources.includes(packaged.exports["."].slice(2))
  ) {
    throw new Error("Packed package has an invalid ESM entry point");
  }

  const modules = join(install, "node_modules");
  for (const dependency of Object.keys(packaged.dependencies ?? {})) {
    const destination = join(modules, dependency);
    mkdirSync(dirname(destination), { recursive: true });
    symlinkSync(join(root, "node_modules", dependency), destination, "dir");
  }
  const installed = join(modules, packaged.name);
  mkdirSync(dirname(installed), { recursive: true });
  symlinkSync(packedRoot, installed, "dir");
  await run(
    "package-import",
    [
      openCode,
      "-e",
      `
    import { realpathSync } from "node:fs";
    import { fileURLToPath } from "node:url";
    const [name, entry] = process.argv.slice(1);
    const resolved = fileURLToPath(import.meta.resolve(name));
    if (realpathSync(resolved) !== entry) throw new Error("Expected extracted package entry");
    const plugin = await import(name);
    if (!plugin.default) throw new Error("Packed entry did not export a plugin");
  `,
      packaged.name,
      join(packedRoot, packaged.exports["."]),
    ],
    {
      cwd: install,
      env: { ...env, BUN_BE_BUN: "1" },
    },
  );
}
