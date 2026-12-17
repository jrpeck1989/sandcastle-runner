import { execFileSync } from "node:child_process";
import { cpSync, existsSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = resolve(root, "dist");

rmSync(distDir, { recursive: true, force: true });

const tscBin = resolve(root, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
execFileSync(tscBin, ["-p", "tsconfig.build.json"], { cwd: root, stdio: "inherit" });

for (const assetDir of ["skills", "data"]) {
  const from = resolve(root, "src", assetDir);
  if (existsSync(from)) {
    cpSync(from, resolve(distDir, assetDir), { recursive: true });
  }
}
