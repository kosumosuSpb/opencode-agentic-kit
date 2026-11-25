import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const original = resolve(process.env.KIT_COVERAGE_ROOT, "src") + sep;
const instrumented = resolve(process.env.KIT_COVERAGE_COPY, "src");

registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith("file:")) {
      const file = fileURLToPath(url);
      if (file.startsWith(original) && file.endsWith(".ts")) {
        const source = readFileSync(join(instrumented, relative(original, file)), "utf8");
        return { format: "module-typescript", source, shortCircuit: true };
      }
    }
    return nextLoad(url, context);
  },
});
