import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli, runCliAsync } from "../src/cli/index.ts";

describe("CLI init subcommand", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "sandcastle-init-cli-"));
    tempDirs.push(dir);
    return dir;
  };

  it("scaffolds a valid language-agnostic config and pinned caller workflow for a Python repo without adding Node/TS files", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "pyproject.toml"), '[project]\nname = "demo-py"\n');

    const initResult = await runCli(["init"], dir);
    expect(initResult.exitCode).toBe(0);
    expect(initResult.stderr).toBe("");
    expect(initResult.stdout).toContain("sandcastle-runner.config.json");
    expect(initResult.stdout).toContain(".github/workflows/sandcastle-delivery.yml");

    // Must not add Node/TypeScript files to a Python repo
    expect(existsSync(join(dir, "package.json"))).toBe(false);
    expect(existsSync(join(dir, "tsconfig.json"))).toBe(false);

    const config = JSON.parse(readFileSync(join(dir, "sandcastle-runner.config.json"), "utf8")) as {
      checks?: { command?: string };
      tracker?: { type?: string };
    };
    expect(config.checks?.command).toBe("pytest");
    expect(config.tracker?.type).toBe("github-issues");

    // Immediately passes `validate`
    const validateResult = await runCli(["validate"], dir);
    expect(validateResult.exitCode).toBe(0);
    expect(validateResult.stdout).toContain("Valid configuration");
  });

  it("refuses to overwrite existing files atomically unless --force is passed", async () => {
    const dir = makeTempDir();
    const originalConfig = '{"schemaVersion": 1, "checks": {"command": "make check"}}\n';
    writeFileSync(join(dir, "sandcastle-runner.config.json"), originalConfig);

    // Without --force: refuses AND does not partially create the workflow file
    const refused = await runCli(["init", "--check-command", "go test ./..."], dir);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("sandcastle-runner.config.json");
    expect(refused.stderr).toContain("--force");
    expect(readFileSync(join(dir, "sandcastle-runner.config.json"), "utf8")).toBe(originalConfig);
    expect(existsSync(join(dir, ".github/workflows/sandcastle-delivery.yml"))).toBe(false);

    // With --force: overwrites cleanly
    const forced = await runCli(["init", "--check-command", "go test ./...", "--force", "--json"], dir);
    expect(forced.exitCode).toBe(0);
    const parsed = JSON.parse(forced.stdout) as {
      ok: boolean;
      files: { path: string; action: string }[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "sandcastle-runner.config.json", action: "overwritten" }),
        expect.objectContaining({ path: ".github/workflows/sandcastle-delivery.yml", action: "created" }),
      ]),
    );
  });

  it("supports custom tracker, mixed harnesses, pinned SHA, and optional harness-binaries Dockerfile, and passes doctor", async () => {
    const dir = makeTempDir();
    const pinnedSha = "1234567890abcdef1234567890abcdef12345678";

    const initResult = await runCli(
      [
        "init",
        "--tracker",
        "linear",
        "--team-key",
        "PLAT",
        "--implement-harness",
        "opencode",
        "--review-harness",
        "codex",
        "--check-command",
        "go test ./...",
        "--runner-sha",
        pinnedSha,
        "--review-app",
        "sandcastle-review-app",
        "--dockerfile",
        "--base-image",
        "golang:1.24-bookworm",
      ],
      dir,
    );
    expect(initResult.exitCode).toBe(0);

    expect(existsSync(join(dir, "sandcastle-runner.config.json"))).toBe(true);
    expect(existsSync(join(dir, ".github/workflows/sandcastle-delivery.yml"))).toBe(true);
    expect(existsSync(join(dir, ".sandcastle/Dockerfile"))).toBe(true);

    const workflow = readFileSync(join(dir, ".github/workflows/sandcastle-delivery.yml"), "utf8");
    expect(workflow).toContain(`@${pinnedSha}`);
    expect(workflow).toContain("review-app: sandcastle-review-app");
    expect(workflow).toContain("LINEAR_API_KEY");
    expect(workflow).toContain("SANDCASTLE_OPENROUTER_API_KEY");
    expect(workflow).toContain("SANDCASTLE_CODEX_API_KEY");

    const dockerfile = readFileSync(join(dir, ".sandcastle/Dockerfile"), "utf8");
    expect(dockerfile).toContain("COPY --from=harness-binaries /usr/local/ /usr/local/");
    expect(dockerfile).toContain("FROM golang:1.24-bookworm");

    // Newly initialized project passes `doctor` cleanly when branch protection and runtime are healthy
    const doctorResult = await runCliAsync(["doctor", "--profile", "ci", "--json"], {
      cwd: dir,
      env: {},
      checkRuntime: () => Promise.resolve(true),
      checkBranchProtection: () =>
        Promise.resolve({
          kind: "checked",
          repo: "example-org/example-repo",
          defaultBranch: "main",
          allowAutoMerge: false,
          classic: {
            requiredApprovingReviewCount: 1,
            dismissStaleReviews: true,
            enforceAdmins: true,
            allowForcePushes: false,
            allowDeletions: false,
            hasBypassAllowances: false,
          },
          rulesets: [],
        }),
    });
    expect(doctorResult.exitCode).toBe(0);
    const report = JSON.parse(doctorResult.stdout) as { ok: boolean; summary: { fail: number; warn: number } };
    expect(report.ok).toBe(true);
    expect(report.summary.fail).toBe(0);
    expect(report.summary.warn).toBe(0);
  });

  it("refuses forbidden .factory/ config paths and unpinned runner refs without creating any files", async () => {
    const dir = makeTempDir();
    const forbidden = await runCli(["init", "--config", ".factory/sandcastle-runner.config.json"], dir);
    expect(forbidden.exitCode).toBe(1);
    expect(forbidden.stderr).toContain(".factory");
    expect(existsSync(join(dir, ".factory"))).toBe(false);

    const floatingRef = await runCli(["init", "--runner-sha", "v1.0.0"], dir);
    expect(floatingRef.exitCode).toBe(1);
    expect(floatingRef.stderr).toContain("40-character");
    expect(existsSync(join(dir, "sandcastle-runner.config.json"))).toBe(false);
  });

  it("writes the drain trigger only when --drain-after-merge is passed, and never over an existing one", async () => {
    const dir = makeTempDir();
    const trigger = join(dir, ".github/workflows/drain-after-merge.yml");
    expect((await runCli(["init", "--check-command", "npm test"], dir)).exitCode).toBe(0);
    expect(existsSync(trigger)).toBe(false);

    const added = await runCli(["init", "--check-command", "npm test", "--drain-after-merge", "--review-app", "my-review-app", "--force"], dir);
    expect(added.exitCode).toBe(0);
    expect(existsSync(trigger)).toBe(true);
    expect((await runCli(["validate"], dir)).exitCode).toBe(0);

    writeFileSync(trigger, "mine\n");
    rmSync(join(dir, "sandcastle-runner.config.json"));
    rmSync(join(dir, ".github/workflows/sandcastle-delivery.yml"));
    const refused = await runCli(["init", "--drain-after-merge"], dir);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("drain-after-merge.yml");
    expect(readFileSync(trigger, "utf8")).toBe("mine\n");
  });

  it("scaffolds Linear with --drain-after-merge end-to-end: valid config, caller workflow with LINEAR_API_KEY, and secret-free Drain After Merge", async () => {
    const dir = makeTempDir();
    const initResult = await runCli(
      [
        "init",
        "--tracker",
        "linear",
        "--team-key",
        "PLAT",
        "--check-command",
        "npm test",
        "--review-app",
        "my-review-app",
        "--drain-after-merge",
      ],
      dir,
    );
    expect(initResult.exitCode, initResult.stderr).toBe(0);

    const config = JSON.parse(readFileSync(join(dir, "sandcastle-runner.config.json"), "utf8")) as {
      tracker?: { type?: string; teamKey?: string };
      stack?: { mode?: string; autoDrain?: boolean };
    };
    expect(config.tracker).toMatchObject({ type: "linear", teamKey: "PLAT" });
    expect(config.stack).toEqual({ mode: "github-native", autoDrain: true });

    const caller = readFileSync(join(dir, ".github/workflows/sandcastle-delivery.yml"), "utf8");
    expect(caller).toContain("stack-drain: true");
    expect(caller).toContain("group: sandcastle-delivery");
    expect(caller).toContain("LINEAR_API_KEY: ${{ secrets.LINEAR_API_KEY }}");

    const trigger = readFileSync(join(dir, ".github/workflows/drain-after-merge.yml"), "utf8");
    expect(trigger).toContain("actions: write");
    expect(trigger).toContain("startsWith(github.head_ref, 'factory/issue-')");
    expect(trigger).not.toContain("LINEAR_API_KEY");
    expect(trigger).not.toContain("secrets.");
    expect(trigger).not.toContain("actions/checkout");

    const validateResult = await runCli(["validate"], dir);
    expect(validateResult.exitCode, validateResult.stderr).toBe(0);

    const localDir = makeTempDir();
    const localRefused = await runCli(["init", "--tracker", "local-markdown", "--workflow", "--drain-after-merge"], localDir);
    expect(localRefused.exitCode).toBe(1);
    expect(localRefused.stderr).toMatch(/github-issues or linear/);
  });

  it("scaffolds --credential-mode subscription into a project that passes doctor --offline --profile ci", async () => {
    const dir = makeTempDir();
    const initResult = await runCli(
      [
        "init",
        "--tracker", "linear",
        "--team-key", "TEST",
        "--credential-mode", "subscription",
        "--check-command", "echo ok",
        "--drain-after-merge",
        "--review-app", "test-review",
        "--runner-ref", "1234567890abcdef1234567890abcdef12345678",
      ],
      dir,
    );
    expect(initResult.exitCode, initResult.stderr).toBe(0);

    const config = JSON.parse(readFileSync(join(dir, "sandcastle-runner.config.json"), "utf8")) as {
      roles: Record<string, { credentialMode: string }>;
    };
    expect(Object.entries(config.roles).map(([role, { credentialMode }]) => [role, credentialMode])).toEqual([
      ["implement", "subscription"],
      ["fix", "subscription"],
      ["review", "subscription"],
    ]);
    const caller = readFileSync(join(dir, ".github/workflows/sandcastle-delivery.yml"), "utf8");
    expect(caller).toContain("SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: ${{ secrets.SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN }}");
    expect(caller).not.toContain("SANDCASTLE_CLAUDE_API_KEY");

    // With no credentials in the environment, and with only the subscription token that the workflow passes.
    for (const env of [{}, { SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: "test-subscription-token" }]) {
      const doctorResult = await runCli(["doctor", "--offline", "--profile", "ci", "--json"], dir, env);
      expect(doctorResult.exitCode, doctorResult.stdout).toBe(0);
      expect(JSON.parse(doctorResult.stdout)).toMatchObject({ ok: true, summary: { fail: 0 } });
    }
  });

  it.each([
    [["--harness", "antigravity", "--credential-mode", "subscription"], 'Harness "antigravity" does not support credential mode "subscription"'],
    [["--credential-mode", "oauth"], "--credential-mode must be one of: subscription, api-key."],
    [["--credential-mode"], "Flag --credential-mode requires a value."],
  ])("refuses init %j without writing any files", async (args, message) => {
    const dir = makeTempDir();
    const refused = await runCli(["init", ...args], dir);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(message);
    expect(readdirSync(dir)).toEqual([]);
  });
});
