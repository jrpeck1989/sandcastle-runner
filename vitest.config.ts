import { readFileSync } from "node:fs";
import { configDefaults, defineConfig } from "vitest/config";

const generated = JSON.parse(readFileSync(new URL("./generated-paths.json", import.meta.url), "utf8")) as {
  paths: string[];
};

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: [...configDefaults.exclude, ...generated.paths.map((path) => `${path}/**`)],
  },
});
