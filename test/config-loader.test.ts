import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadRunnerConfig } from "../src/adapters/config-loader.ts";

const tempDirs: string[] = [];

const makeTempRepo = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-runner-config-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("filesystem config loader", () => {
  it("loads sandcastle-runner.config.json from the repository root", () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        container: { resources: { memory: "8g", cpus: 4, pidsLimit: 1024 } },
      }),
    );

    const loaded = loadRunnerConfig({ rootDir: repo });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.sourcePath).toBe(join(repo, "sandcastle-runner.config.json"));
    expect(loaded.config.container.resources).toEqual({ memory: "8g", cpus: 4, pidsLimit: 1024 });
  });

  it("falls back to .sandcastle-runner.json when sandcastle-runner.config.json is absent", () => {
    const repo = makeTempRepo();
    writeFileSync(join(repo, ".sandcastle-runner.json"), JSON.stringify({ schemaVersion: 1, maxFixCycles: 1 }));

    const loaded = loadRunnerConfig({ rootDir: repo });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.sourcePath).toBe(join(repo, ".sandcastle-runner.json"));
    expect(loaded.config.maxFixCycles).toBe(1);
  });

  it("refuses ambiguous setups when both config filenames exist simultaneously", () => {
    const repo = makeTempRepo();
    writeFileSync(join(repo, "sandcastle-runner.config.json"), JSON.stringify({ schemaVersion: 1 }));
    writeFileSync(join(repo, ".sandcastle-runner.json"), JSON.stringify({ schemaVersion: 1 }));

    const loaded = loadRunnerConfig({ rootDir: repo });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    expect(loaded.issues.map((issue) => issue.code)).toContain("CONFIG_AMBIGUOUS_FILES");
  });

  it("refuses explicit config paths inside .factory/", () => {
    const repo = makeTempRepo();
    mkdirSync(join(repo, ".factory"), { recursive: true });
    const forbiddenPath = join(repo, ".factory", "sandcastle-runner.config.json");
    writeFileSync(forbiddenPath, JSON.stringify({ schemaVersion: 1 }));

    const loaded = loadRunnerConfig({ rootDir: repo, configPath: forbiddenPath });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    expect(loaded.issues.map((issue) => issue.code)).toContain("CONFIG_FORBIDDEN_PATH");
  });

  it("reports CONFIG_PARSE_ERROR for malformed JSON and CONFIG_NOT_FOUND when missing", () => {
    const repo = makeTempRepo();
    const missing = loadRunnerConfig({ rootDir: repo });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.issues.map((issue) => issue.code)).toContain("CONFIG_NOT_FOUND");
    }

    writeFileSync(join(repo, "sandcastle-runner.config.json"), "{ invalid json");
    const broken = loadRunnerConfig({ rootDir: repo });
    expect(broken.ok).toBe(false);
    if (!broken.ok) {
      expect(broken.issues.map((issue) => issue.code)).toContain("CONFIG_PARSE_ERROR");
    }
  });

  it("returns default config when allowMissingDefaults is true and no config file exists", () => {
    const repo = makeTempRepo();
    const loaded = loadRunnerConfig({ rootDir: repo, allowMissingDefaults: true });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.sourcePath).toBeUndefined();
    expect(loaded.config.container.resources).toEqual({ memory: "4g", cpus: 2, pidsLimit: 512 });
  });

  it("rejects path traversal, external absolute paths, and symlink escapes (STD-5)", () => {
    const outside = makeTempRepo();
    const outsideConfig = join(outside, "outside.json");
    writeFileSync(outsideConfig, JSON.stringify({ schemaVersion: 1 }));

    const repo = makeTempRepo();
    symlinkSync(outsideConfig, join(repo, "linked.json"));
    symlinkSync(outsideConfig, join(repo, "sandcastle-runner.config.json"));

    for (const configPath of ["../outside.json", outsideConfig, "linked.json", undefined]) {
      const loaded = loadRunnerConfig({ rootDir: repo, ...(configPath === undefined ? {} : { configPath }) });
      expect(loaded.ok, `configPath ${String(configPath)} should be refused`).toBe(false);
      if (!loaded.ok) expect(loaded.issues.map((issue) => issue.code)).toContain("CONFIG_FORBIDDEN_PATH");
    }
  });
});
