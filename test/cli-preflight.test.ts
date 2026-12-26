import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runActionStage } from "../src/action/stages.ts";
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

  it("enforces dual-gate allowUnprotectedDefaultBranch opt-out in CI live preflight (CLI and action stage)", async () => {
    const dir = makeRepoDir();
    const baseCiEnv = {
      PATH: process.env.PATH,
      SANDCASTLE_PROVIDER_MODE: "live",
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY: "example-org/example-repo",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REF_PROTECTED: "false",
    };

    // 1. Default: fails closed when GITHUB_REF_PROTECTED=false.
    const defaultRefused = await runCli(
      [
        "preflight",
        "--mode",
        "live",
        "--profile",
        "ci",
        "--check",
        "missing-access",
        "--default-branch",
        "main",
        "--confirm",
        "run live preflight",
        "--json",
      ],
      dir,
      baseCiEnv,
    );
    expect(defaultRefused.exitCode).toBe(1);
    expect(defaultRefused.stdout).toContain("GITHUB_REF_PROTECTED=true");

    // 2. Only CLI flag (config false): fails closed.
    const flagOnlyRefused = await runCli(
      [
        "preflight",
        "--mode",
        "live",
        "--profile",
        "ci",
        "--check",
        "missing-access",
        "--default-branch",
        "main",
        "--allow-unprotected-default-branch",
        "--confirm",
        "run live preflight",
        "--json",
      ],
      dir,
      baseCiEnv,
    );
    expect(flagOnlyRefused.exitCode).toBe(1);
    expect(flagOnlyRefused.stdout).toContain("BOTH allowUnprotectedDefaultBranch: true");

    // 3. Only config true (no CLI flag / no action input): fails closed.
    writeFileSync(
      join(dir, "sandcastle-runner.config.json"),
      JSON.stringify({ schemaVersion: 1, allowUnprotectedDefaultBranch: true }),
    );
    const configOnlyRefused = await runCli(
      [
        "preflight",
        "--mode",
        "live",
        "--profile",
        "ci",
        "--check",
        "missing-access",
        "--default-branch",
        "main",
        "--confirm",
        "run live preflight",
        "--json",
      ],
      dir,
      baseCiEnv,
    );
    expect(configOnlyRefused.exitCode).toBe(1);
    expect(configOnlyRefused.stdout).toContain("BOTH allowUnprotectedDefaultBranch: true");

    // 4. BOTH set passes CI live preflight (via action stage and CLI) with warning output + GITHUB_STEP_SUMMARY.
    const summaryPath = join(dir, "preflight-summary.md");
    writeFileSync(summaryPath, "", "utf8");
    const actionPassed = await runActionStage({
      cwd: dir,
      env: {
        ...baseCiEnv,
        GITHUB_STEP_SUMMARY: summaryPath,
        INPUT_STAGE: "preflight",
        INPUT_MODE: "live",
        INPUT_CHECK: "missing-access",
        "INPUT_DEFAULT-BRANCH": "main",
        "INPUT_ALLOW-UNPROTECTED-DEFAULT-BRANCH": "true",
        INPUT_CONFIRM: "run live preflight",
      },
    });
    expect(actionPassed.exitCode, actionPassed.stdout + actionPassed.stderr).toBe(0);
    expect(actionPassed.stdout).toContain("::warning::Unprotected default branch opt-out is active");
    expect(actionPassed.stdout).toContain("Sandcastle preflight (live: missing-access)");
    const summary = readFileSync(summaryPath, "utf8");
    expect(summary).toContain("[!WARNING]");
    expect(summary).toContain("Unprotected Main Branch opt-out is active");

    // 5. BOTH set STILL rejects wrong GITHUB_REF, pull_request event, and RUNNER_DEBUG=1.
    const wrongRef = await runCli(
      [
        "preflight",
        "--mode",
        "live",
        "--profile",
        "ci",
        "--check",
        "missing-access",
        "--default-branch",
        "main",
        "--allow-unprotected-default-branch",
        "--confirm",
        "run live preflight",
        "--json",
      ],
      dir,
      { ...baseCiEnv, GITHUB_REF: "refs/heads/feature" },
    );
    expect(wrongRef.exitCode).toBe(1);
    expect(wrongRef.stdout).toContain("refs/heads/main");

    const prEvent = await runCli(
      [
        "preflight",
        "--mode",
        "live",
        "--profile",
        "ci",
        "--check",
        "missing-access",
        "--default-branch",
        "main",
        "--allow-unprotected-default-branch",
        "--confirm",
        "run live preflight",
        "--json",
      ],
      dir,
      { ...baseCiEnv, GITHUB_EVENT_NAME: "pull_request" },
    );
    expect(prEvent.exitCode).toBe(1);
    expect(prEvent.stdout).toContain("workflow_dispatch");

    const debugOn = await runCli(
      [
        "preflight",
        "--mode",
        "live",
        "--profile",
        "ci",
        "--check",
        "missing-access",
        "--default-branch",
        "main",
        "--allow-unprotected-default-branch",
        "--confirm",
        "run live preflight",
        "--json",
      ],
      dir,
      { ...baseCiEnv, RUNNER_DEBUG: "1" },
    );
    expect(debugOn.exitCode).toBe(1);
    expect(debugOn.stdout).toContain("RUNNER_DEBUG=1");

    // 6. Omitting --default-branch on CLI or passing empty default-branch: "" to action STILL rejects refs/heads/evil!
    const cliOmittedDefaultBranch = await runCli(
      [
        "preflight",
        "--mode",
        "live",
        "--profile",
        "ci",
        "--check",
        "missing-access",
        "--allow-unprotected-default-branch",
        "--confirm",
        "run live preflight",
        "--json",
      ],
      dir,
      { ...baseCiEnv, GITHUB_REF: "refs/heads/evil" },
    );
    expect(cliOmittedDefaultBranch.exitCode).toBe(1);
    expect(cliOmittedDefaultBranch.stdout).toContain("refs/heads/main");

    const actionEmptyDefaultBranch = await runActionStage({
      cwd: dir,
      env: {
        ...baseCiEnv,
        GITHUB_REF: "refs/heads/evil",
        INPUT_STAGE: "preflight",
        INPUT_MODE: "live",
        INPUT_CHECK: "missing-access",
        "INPUT_DEFAULT-BRANCH": "",
        "INPUT_ALLOW-UNPROTECTED-DEFAULT-BRANCH": "true",
        INPUT_CONFIRM: "run live preflight",
      },
    });
    expect(actionEmptyDefaultBranch.exitCode).toBe(1);
    expect(actionEmptyDefaultBranch.stdout).toContain("refs/heads/main");
  });
});
