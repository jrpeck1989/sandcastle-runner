import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const cliEntry = resolve(import.meta.dirname, "../src/cli/index.ts");

describe("CLI entry point", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // npm installs a package's `bin` as a symlink in node_modules/.bin. Node
  // resolves the symlink for import.meta.url but leaves process.argv[1] as the
  // link path, so a naive "am I the main module?" check silently does nothing.
  it("runs when started through a symlink, as npm-installed bins are", () => {
    const dir = mkdtempSync(join(tmpdir(), "sr-bin-"));
    dirs.push(dir);
    const link = join(dir, "sandcastle-runner.ts");
    symlinkSync(cliEntry, link);

    const result = spawnSync(process.execPath, [link, "--help"], { encoding: "utf8" });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("sandcastle-runner — reusable multi-harness delivery platform");
  });

  it("does not run when imported as a module", async () => {
    const mod = await import("../src/cli/index.ts");
    expect(typeof mod.runCliAsync).toBe("function");
  });
});
