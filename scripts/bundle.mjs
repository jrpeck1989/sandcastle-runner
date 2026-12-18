/**
 * Builds the self-contained release bundle that the GitHub Action runs:
 * one Node 24 ESM JavaScript file with every dependency, prompt, schema, and
 * default registry bundled inside, plus the checksum-pinned skills directory.
 *
 * The output under `bundle/` is committed so consumers pinning a release
 * commit SHA execute strictly from the released bundle with zero `npm install`
 * and zero code loaded from the untrusted consumer workspace.
 */
import { isBuiltin } from "node:module";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** @param {string} outDir */
export const buildBundle = async (outDir) => {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(join(outDir, "action"), { recursive: true });
  const { metafile } = await build({
    metafile: true,
    absWorkingDir: root,
    entryPoints: ["src/action/index.ts"],
    outfile: join(outDir, "action", "index.js"),
    bundle: true,
    platform: "node",
    target: "node24",
    format: "esm",
    legalComments: "inline",
    logLevel: "warning",
    // CommonJS dependencies inside an ES module still call `require` for Node built-ins.
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);',
    },
  });
  const missing = Object.values(metafile.outputs).flatMap(({ imports }) =>
    imports.filter(({ path, external }) => external && !isBuiltin(path)),
  );
  if (missing.length > 0) {
    throw new Error(
      `The bundle would load these from outside the release: ${missing.map(({ path }) => path).join(", ")}`,
    );
  }
  // `skills-loader.ts` reads `../skills` relative to the executing module (`bundle/action/index.js`).
  cpSync(join(root, "src", "skills"), join(outDir, "skills"), { recursive: true });
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildBundle(join(root, "bundle"));
}
