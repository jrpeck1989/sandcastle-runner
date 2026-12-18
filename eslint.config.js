import js from "@eslint/js";
import tseslint from "typescript-eslint";
import generated from "./generated-paths.json" with { type: "json" };

const PURE_CORE_FORBIDDEN_PATHS = [
  { name: "@ai-hero/sandcastle", message: "Pure core must not import @ai-hero/sandcastle directly; use an adapter." },
  { name: "node:fs", message: "Pure core must not perform filesystem I/O." },
  { name: "node:fs/promises", message: "Pure core must not perform filesystem I/O." },
  { name: "fs", message: "Pure core must not perform filesystem I/O." },
  { name: "fs/promises", message: "Pure core must not perform filesystem I/O." },
  { name: "node:child_process", message: "Pure core must not spawn processes." },
  { name: "child_process", message: "Pure core must not spawn processes." },
  { name: "node:http", message: "Pure core must not perform network I/O." },
  { name: "http", message: "Pure core must not perform network I/O." },
  { name: "node:https", message: "Pure core must not perform network I/O." },
  { name: "https", message: "Pure core must not perform network I/O." },
  { name: "node:http2", message: "Pure core must not perform network I/O." },
  { name: "http2", message: "Pure core must not perform network I/O." },
  { name: "node:net", message: "Pure core must not perform network I/O." },
  { name: "net", message: "Pure core must not perform network I/O." },
  { name: "node:tls", message: "Pure core must not perform network I/O." },
  { name: "tls", message: "Pure core must not perform network I/O." },
  { name: "node:dns", message: "Pure core must not perform network I/O." },
  { name: "dns", message: "Pure core must not perform network I/O." },
  { name: "node:dgram", message: "Pure core must not perform network I/O." },
  { name: "dgram", message: "Pure core must not perform network I/O." },
  { name: "node:os", message: "Pure core must not read host OS state." },
  { name: "os", message: "Pure core must not read host OS state." },
  { name: "node:process", message: "Pure core must not access host process state." },
  { name: "process", message: "Pure core must not access host process state." },
  { name: "node:readline", message: "Pure core must not perform interactive I/O." },
  { name: "readline", message: "Pure core must not perform interactive I/O." },
  { name: "node:worker_threads", message: "Pure core must not spawn workers." },
  { name: "worker_threads", message: "Pure core must not spawn workers." },
];

export default tseslint.config(
  // `bundle/` is generated too, but committed: consumers run it straight from a pinned commit.
  { ignores: [...generated.paths.map((path) => `${path}/`), "bundle/"] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
    },
  },
  {
    files: ["src/core/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: PURE_CORE_FORBIDDEN_PATHS,
          patterns: [
            {
              group: ["@ai-hero/sandcastle/*"],
              message: "Pure core must not import @ai-hero/sandcastle directly; use an adapter.",
            },
            {
              group: ["../adapters/*", "../adapters/**", "../cli/*", "../cli/**"],
              message: "Pure core must not depend on adapters or CLI entrypoints.",
            },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        { name: "fetch", message: "Pure core must not perform network I/O." },
        { name: "process", message: "Pure core must not access host process state; pass inputs explicitly." },
      ],
    },
  },
  {
    files: ["**/*.js", "**/*.mjs"],
    ...tseslint.configs.disableTypeChecked,
  },
);
