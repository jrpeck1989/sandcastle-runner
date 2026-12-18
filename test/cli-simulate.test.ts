import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { IMPLEMENT_SCENARIOS } from "../src/core/implement-scenarios.ts";

describe("CLI simulate subcommand", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeRepoDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "sandcastle-cli-simulate-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "sandcastle-runner.config.json"), JSON.stringify({ schemaVersion: 1 }));
    return dir;
  };

  it("lists all built-in simulation scenarios via --list", async () => {
    const dir = makeRepoDir();
    const res = await runCli(["simulate", "--list", "--json"], dir, { PATH: process.env.PATH });
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout) as { scenarios: { name: string; description: string }[] };
    expect(parsed.scenarios.map((s) => s.name)).toEqual([...IMPLEMENT_SCENARIOS]);
  });

  it("runs a delivery scenario end-to-end against a real temp git repo with zero secrets", async () => {
    const dir = makeRepoDir();
    const res = await runCli(["simulate", "--scenario", "blocked-precedence", "--json"], dir, {
      PATH: process.env.PATH,
    });
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      scenario: string;
      matched: boolean;
      mismatches: string[];
      steps: { label: string; outcome: string }[];
    };
    expect(parsed.scenario).toBe("blocked-precedence");
    expect(parsed.matched).toBe(true);
    expect(parsed.mismatches).toEqual([]);
    expect(parsed.steps[0]?.outcome).toBe("blocked");
  }, 15_000);

  it("runs checkpoint-resume scenario end-to-end and renders Markdown summary", async () => {
    const dir = makeRepoDir();
    const res = await runCli(["simulate", "--scenario", "checkpoint-resume"], dir, {
      PATH: process.env.PATH,
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("Sandcastle delivery simulation: checkpoint-resume");
    expect(res.stdout).toContain("PASS — behaved as expected");
    expect(res.stdout).toContain("resumed from checkpoint");
  }, 15_000);

  it("refuses to run simulate when real provider credentials exist in host env", async () => {
    const dir = makeRepoDir();
    const res = await runCli(["simulate", "--scenario", "success", "--json"], dir, {
      PATH: process.env.PATH,
      SANDCASTLE_CLAUDE_API_KEY: "real-secret-must-not-run-in-simulate",
    });
    expect(res.exitCode).toBe(1);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; problems: string[] };
    expect(parsed.ok).toBe(false);
    expect(parsed.problems.some((p) => p.includes("SANDCASTLE_CLAUDE_API_KEY"))).toBe(true);
  });

  it("rejects unknown simulation scenario names cleanly", async () => {
    const dir = makeRepoDir();
    const res = await runCli(["simulate", "--scenario", "does-not-exist"], dir, { PATH: process.env.PATH });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("Unknown simulation scenario");
  });
});
