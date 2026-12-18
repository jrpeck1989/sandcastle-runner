import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";

describe("CLI preflight subcommand", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeRepoDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "sandcastle-cli-preflight-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "AGENTS.md"), "# Agent Instructions\n");
    writeFileSync(join(dir, "sandcastle-runner.config.json"), JSON.stringify({ schemaVersion: 1 }));
    return dir;
  };

  it("runs simulated preflight end-to-end with process runner and reports structured JSON pass diagnostics", async () => {
    const dir = makeRepoDir();
    const result = await runCli(["preflight", "--mode", "simulated", "--runner", "process", "--json"], dir, {
      PATH: process.env.PATH,
    });

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      ready: boolean;
      mode: string;
      stage: string;
      probeSource: string;
      roles: { role: string; status: string }[];
    };
    expect(parsed.ready).toBe(true);
    expect(parsed.mode).toBe("simulated");
    expect(parsed.stage).toBe("ready");
    expect(parsed.probeSource).toBe("simulated");
    expect(parsed.roles).toHaveLength(4);
    expect(parsed.roles.map((r) => r.role)).toEqual(["implement", "review", "fix", "pr-writer"]);
    expect(parsed.roles.every((r) => r.status === "pass")).toBe(true);
  });

  it("refuses simulated preflight when real provider credentials are present in host env", async () => {
    const dir = makeRepoDir();
    const result = await runCli(["preflight", "--mode", "simulated", "--runner", "process", "--json"], dir, {
      PATH: process.env.PATH,
      SANDCASTLE_CLAUDE_API_KEY: "real-key-must-be-refused",
    });

    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.stdout) as { ready: boolean; problems: string[] };
    expect(parsed.ready).toBe(false);
    expect(parsed.problems.some((p) => p.includes("SANDCASTLE_CLAUDE_API_KEY"))).toBe(true);
  });

  it("runs failure scenario (provider-error) and reports expected structured failure diagnostics", async () => {
    const dir = makeRepoDir();
    const result = await runCli(
      ["preflight", "--mode", "simulated", "--scenario", "provider-error", "--runner", "process", "--json"],
      dir,
      { PATH: process.env.PATH },
    );

    // Scenario behaved as expected -> exitCode 0, report.ready false at stage "probe"
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      ready: boolean;
      stage: string;
      scenarioMatched: boolean;
      roles: { role: string; status: string; failure?: string }[];
    };
    expect(parsed.scenarioMatched).toBe(true);
    expect(parsed.ready).toBe(false);
    expect(parsed.stage).toBe("probe");
    expect(parsed.roles.find((r) => r.role === "review")).toMatchObject({ status: "fail", failure: "provider-error" });
  });

  it("refuses live preflight cleanly with structured diagnostics when confirmation or credentials fail", async () => {
    const dir = makeRepoDir();
    const result = await runCli(["preflight", "--mode", "live", "--profile", "ci", "--json"], dir, {
      PATH: process.env.PATH,
      GH_TOKEN: "",
    });

    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.stdout) as { ready: boolean; mode: string; problems: string[] };
    expect(parsed.ready).toBe(false);
    expect(parsed.mode).toBe("live");
    expect(parsed.problems.some((p) => p.includes("GH_TOKEN"))).toBe(true);
  });

  it("runs live preflight missing-access check in local profile without starting any container and renders Markdown diagnostics", async () => {
    const dir = makeRepoDir();
    const result = await runCli(
      [
        "preflight",
        "--mode",
        "live",
        "--profile",
        "local",
        "--check",
        "missing-access",
        "--confirm",
        "run live preflight",
      ],
      dir,
      { PATH: process.env.PATH },
    );

    // missing-access check expects refusal at the access stage -> exitCode 0
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Sandcastle preflight (live: missing-access)");
    expect(result.stdout).toContain("refused at stage `access`");
    expect(result.stdout).toContain("missing-access");
  });
});
