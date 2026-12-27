import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli, runCliAsync } from "../src/cli/index.ts";
import { auditRepository } from "../src/adapters/doctor-repo.ts";
import type { DoctorReport } from "../src/core/doctor.ts";

interface FakeBranchApiOptions {
  readonly repo?: string;
  readonly defaultBranch?: string;
  readonly allowAutoMerge?: boolean | "omit";
  readonly protectionStatus?: number;
  readonly protectionBody?: unknown;
  readonly rulesStatus?: number;
  readonly rulesBody?: unknown;
}

const createBranchProtectionDouble = (options: FakeBranchApiOptions = {}) => {
  const repo = options.repo ?? "example-org/example-repo";
  const defaultBranch = options.defaultBranch ?? "main";
  const requests: { method: string; url: string }[] = [];

  const fetchFn: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    requests.push({ method, url });

    const prefix = `https://api.github.com/repos/${repo}`;
    if (url === prefix) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            full_name: repo,
            default_branch: defaultBranch,
            ...(options.allowAutoMerge === "omit" ? {} : { allow_auto_merge: options.allowAutoMerge ?? false }),
          }),
          { status: 200 },
        ),
      );
    }
    if (url === `${prefix}/branches/${encodeURIComponent(defaultBranch)}/protection`) {
      const status = options.protectionStatus ?? 200;
      const body =
        options.protectionBody !== undefined
          ? options.protectionBody
          : status === 200
            ? {
                required_pull_request_reviews: {
                  required_approving_review_count: 1,
                  dismiss_stale_reviews: true,
                  bypass_pull_request_allowances: { users: [], teams: [], apps: [] },
                },
                enforce_admins: { enabled: true },
                allow_force_pushes: { enabled: false },
                allow_deletions: { enabled: false },
              }
            : { message: "Branch not protected" };
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    }
    if (url === `${prefix}/rules/branches/${encodeURIComponent(defaultBranch)}`) {
      const status = options.rulesStatus ?? 200;
      const body = options.rulesBody ?? [];
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    }
    return Promise.resolve(new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }));
  };

  return { fetchFn, requests, repo };
};

const writeHealthyFixture = (dir: string): void => {
  writeFileSync(
    join(dir, "sandcastle-runner.config.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        requireDistinctReviewer: true,
        checks: { command: "npm run check" },
        container: {
          runtime: "docker",
          image: "ghcr.io/example-org/sandcastle-runner-node24@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        },
      },
      null,
      2,
    ),
  );
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  writeFileSync(
    join(dir, ".github", "workflows", "ci.yml"),
    [
      "name: CI",
      "on:",
      "  pull_request:",
      "  push:",
      "    branches: [main]",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  check:",
      "    runs-on: ubuntu-24.04",
      "    steps:",
      "      - run: npm run check",
    ].join("\n"),
  );
};

describe("CLI doctor subcommand", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "sandcastle-doctor-cli-"));
    tempDirs.push(dir);
    return dir;
  };

  it("passes cleanly on a properly configured fixture repository using read-only GitHub API calls", async () => {
    const dir = makeTempDir();
    writeHealthyFixture(dir);
    const fakeGitHub = createBranchProtectionDouble();

    const result = await runCliAsync(["doctor", "--profile", "ci", "--repo", fakeGitHub.repo, "--json"], {
      cwd: dir,
      env: { GITHUB_TOKEN: "test-readonly-audit-token" },
      fetchFn: fakeGitHub.fetchFn,
      checkRuntime: () => Promise.resolve(true),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    // Strictly read-only GETs
    expect(fakeGitHub.requests.length).toBeGreaterThanOrEqual(2);
    expect(fakeGitHub.requests.every((req) => req.method === "GET")).toBe(true);

    const report = JSON.parse(result.stdout) as DoctorReport;
    expect(report.ok).toBe(true);
    expect(report.summary.fail).toBe(0);
    expect(report.summary.warn).toBe(0);
    expect(report.findings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_OK")).toBe(true);
  });

  it("passes a custom runner branch prefix on to the workflow audit", async () => {
    const dir = makeTempDir();
    writeHealthyFixture(dir);
    writeFileSync(
      join(dir, ".github", "workflows", "preview.yml"),
      [
        "on: pull_request",
        "jobs:",
        "  preview:",
        "    if: ${{ !startsWith(github.head_ref, 'bots/') }}",
        "    runs-on: ubuntu-24.04",
        "    environment: preview",
        "    steps:",
        "      - run: ./preview.sh",
      ].join("\n"),
    );
    const statusOf = async (options: { readonly branchPrefix?: string }) => {
      const report = await auditRepository({ rootDir: dir, env: {}, offline: true, profile: "local", ...options });
      return report.findings.filter((f) => f.location === ".github/workflows/preview.yml").map((f) => f.status);
    };
    expect(await statusOf({ branchPrefix: "bots/" })).toEqual(["warn"]);
    expect(await statusOf({})).toEqual(["fail"]);
  });

  it("accepts strict repository rulesets when classic branch protection returns 404", async () => {
    const dir = makeTempDir();
    writeHealthyFixture(dir);
    const fakeGitHub = createBranchProtectionDouble({
      protectionStatus: 404,
      rulesStatus: 200,
      rulesBody: [
        { type: "pull_request", parameters: { required_approving_review_count: 1 } },
        { type: "non_fast_forward" },
        { type: "deletion" },
      ],
    });

    const result = await runCliAsync(["doctor", "--profile", "ci", "--repo", fakeGitHub.repo], {
      cwd: dir,
      env: { GITHUB_TOKEN: "test-readonly-audit-token" },
      fetchFn: fakeGitHub.fetchFn,
      checkRuntime: () => Promise.resolve(true),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("PASS");
    expect(result.stdout).toContain("DOCTOR_BRANCH_PROTECTION_OK");
  });

  it("exits non-zero and reports every blocking misconfiguration across config, checks, credentials, workflows, branch protection, and container", async () => {
    const dir = makeTempDir();
    // 1. Forbidden config in .factory/ AND missing check command + disabled distinct reviewer in root config
    mkdirSync(join(dir, ".factory"), { recursive: true });
    writeFileSync(join(dir, ".factory", "sandcastle-runner.config.json"), '{"schemaVersion":1}');
    writeFileSync(
      join(dir, "sandcastle-runner.config.json"),
      JSON.stringify({ schemaVersion: 1, requireDistinctReviewer: false }),
    );

    // 2. `.sandcastle/.env` with blank-valued host key + root Dockerfile
    mkdirSync(join(dir, ".sandcastle"), { recursive: true });
    writeFileSync(join(dir, ".sandcastle", ".env"), "GITHUB_TOKEN=\n");
    writeFileSync(join(dir, ".sandcastle", "Dockerfile"), "FROM node:24-slim\nUSER root\n");

    // 3. Unsafe workflows: deploy on push, pull_request_target with secrets, same-repo PR with secrets, secrets: inherit
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(
      join(dir, ".github", "workflows", "unsafe-deploy.yml"),
      [
        "name: Unsafe Deploy",
        "on: push",
        "jobs:",
        "  deploy:",
        "    runs-on: ubuntu-24.04",
        "    environment: prod",
        "    steps:",
        "      - run: terraform apply -auto-approve",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, ".github", "workflows", "unsafe-pr.yml"),
      [
        "name: Unsafe PR",
        "on: [pull_request, pull_request_target]",
        "jobs:",
        "  caller:",
        "    uses: org/repo/.github/workflows/sub.yml@main",
        "    secrets: inherit",
        "  leak:",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      - run: echo test",
        "        env:",
        "          MY_SECRET: ${{ secrets.MY_SECRET }}",
      ].join("\n"),
    );

    // 4. Unprotected branch + auto-merge enabled
    const fakeGitHub = createBranchProtectionDouble({
      allowAutoMerge: true,
      protectionStatus: 404,
      rulesBody: [],
    });

    const fakeApiKey = ["sk", "ant", "api03-verysecretvalue123456"].join("-");
    const fakeSubToken = ["sk", "ant", "oat01-verysecretvalue654321"].join("-");

    const result = await runCliAsync(["doctor", "--profile", "ci", "--repo", fakeGitHub.repo, "--json"], {
      cwd: dir,
      env: {
        GITHUB_TOKEN: "test-readonly-audit-token",
        SANDCASTLE_CLAUDE_API_KEY: fakeApiKey,
        SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: fakeSubToken,
      },
      fetchFn: fakeGitHub.fetchFn,
      checkRuntime: () => Promise.resolve(false),
    });

    expect(result.exitCode).toBe(1);
    // Secret values must NEVER leak into output
    expect(result.stdout).not.toContain(fakeApiKey);
    expect(result.stdout).not.toContain(fakeSubToken);

    const report = JSON.parse(result.stdout) as DoctorReport;
    expect(report.ok).toBe(false);
    const failCodes = new Set(report.findings.filter((f) => f.status === "fail").map((f) => f.code));
    expect(failCodes).toEqual(
      new Set([
        "DOCTOR_CONFIG_FORBIDDEN_PATH",
        "DOCTOR_DISTINCT_REVIEWER_DISABLED",
        "DOCTOR_CHECKS_MISSING",
        "DOCTOR_SANDBOX_ENV_FORBIDDEN_KEY",
        "DOCTOR_CREDENTIALS_AMBIGUOUS",
        "DOCTOR_WORKFLOW_UNSAFE_PUSH",
        "DOCTOR_WORKFLOW_SECRETS_INHERIT",
        "DOCTOR_WORKFLOW_UNSAFE_PR_TARGET",
        "DOCTOR_WORKFLOW_UNSAFE_PR_SECRETS",
        "DOCTOR_AUTO_MERGE_ENABLED",
        "DOCTOR_BRANCH_PROTECTION_MISSING",
        "DOCTOR_CONTAINER_RUNTIME_UNAVAILABLE",
        "DOCTOR_DOCKERFILE_ROOT_USER",
      ]),
    );
    // Every failing finding provides actionable remediation
    for (const finding of report.findings.filter((f) => f.status === "fail")) {
      expect(finding.remediation && finding.remediation.trim().length > 0).toBe(true);
    }
  });

  it("handles offline mode, local mode without GitHub token, CI mode without token, and --strict cleanly", async () => {
    const dir = makeTempDir();
    writeHealthyFixture(dir);

    // Offline mode: skips remote GitHub and daemon checks -> exit 0 with warning
    const offline = await runCli(["doctor", "--offline", "--json"], dir, {});
    expect(offline.exitCode).toBe(0);
    const offlineReport = JSON.parse(offline.stdout) as DoctorReport;
    expect(offlineReport.ok).toBe(true);
    expect(offlineReport.findings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_SKIPPED_OFFLINE" && f.status === "warn")).toBe(true);

    // --strict fails when warnings exist
    const offlineStrict = await runCli(["doctor", "--offline", "--strict"], dir, {});
    expect(offlineStrict.exitCode).toBe(1);

    // Local profile without GITHUB_TOKEN -> warns and exits 0
    const localNoToken = await runCliAsync(["doctor", "--profile", "local", "--json"], {
      cwd: dir,
      env: {},
      checkRuntime: () => Promise.resolve(true),
    });
    expect(localNoToken.exitCode).toBe(0);
    const localReport = JSON.parse(localNoToken.stdout) as DoctorReport;
    expect(localReport.findings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_SKIPPED_LOCAL" && f.status === "warn")).toBe(true);

    // CI profile without GITHUB_TOKEN -> fails with DOCTOR_BRANCH_PROTECTION_NO_TOKEN
    const ciNoToken = await runCliAsync(["doctor", "--profile", "ci", "--json"], {
      cwd: dir,
      env: {},
      checkRuntime: () => Promise.resolve(true),
    });
    expect(ciNoToken.exitCode).toBe(1);
    const ciReport = JSON.parse(ciNoToken.stdout) as DoctorReport;
    expect(ciReport.findings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_NO_TOKEN" && f.status === "fail")).toBe(true);
  });

  it.each([
    [".env\n", undefined, false],
    ["*\n!.gitignore\n", undefined, false],
    ["# .env\nlogs/\n", undefined, true],
    [".env\n!.env\n", undefined, true],
    ["!.env\n", ".sandcastle/.env\n", true],
    [undefined, undefined, true],
  ])("with .sandcastle/.gitignore %j and .gitignore %j, warns about an unignored .sandcastle/.env: %s", async (nested, root, warns) => {
    const dir = makeTempDir();
    writeHealthyFixture(dir);
    mkdirSync(join(dir, ".sandcastle"));
    writeFileSync(join(dir, ".sandcastle", ".env"), "NODE_ENV=test\n");
    if (nested !== undefined) writeFileSync(join(dir, ".sandcastle", ".gitignore"), nested);
    if (root !== undefined) writeFileSync(join(dir, ".gitignore"), root);

    const result = await runCli(["doctor", "--offline", "--json"], dir, {});
    const codes = (JSON.parse(result.stdout) as DoctorReport).findings.map((finding) => finding.code);
    expect(codes.includes("DOCTOR_ENV_GITIGNORE_MISSING")).toBe(warns);
  });

  it("reports HTTP 403 unreadable branch protection clearly", async () => {
    const dir = makeTempDir();
    writeHealthyFixture(dir);
    const forbiddenApi = createBranchProtectionDouble({
      protectionStatus: 403,
      protectionBody: { message: "Resource not accessible by integration" },
      rulesStatus: 403,
      rulesBody: { message: "Resource not accessible by integration" },
    });

    const result = await runCliAsync(["doctor", "--profile", "ci", "--repo", forbiddenApi.repo, "--json"], {
      cwd: dir,
      env: { GITHUB_TOKEN: "test-limited-audit-token" },
      fetchFn: forbiddenApi.fetchFn,
      checkRuntime: () => Promise.resolve(true),
    });

    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout) as DoctorReport;
    expect(report.findings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_UNREADABLE" && f.status === "fail")).toBe(true);
  });

  it("passes doctor --profile ci with warnings when allowUnprotectedDefaultBranch is true on missing or 403 protection, but still fails on allow_auto_merge: true", async () => {
    const dir = makeTempDir();
    writeHealthyFixture(dir);
    writeFileSync(
      join(dir, "sandcastle-runner.config.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          requireDistinctReviewer: true,
          allowUnprotectedDefaultBranch: true,
          checks: { command: "npm run check" },
          container: {
            runtime: "docker",
            image: "ghcr.io/example-org/sandcastle-runner-node24@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          },
        },
        null,
        2,
      ),
    );

    const missingApi = createBranchProtectionDouble({
      allowAutoMerge: false,
      protectionStatus: 404,
      rulesBody: [],
    });
    const missingRes = await runCliAsync(["doctor", "--profile", "ci", "--repo", missingApi.repo, "--json"], {
      cwd: dir,
      env: { GITHUB_TOKEN: "test-readonly-audit-token" },
      fetchFn: missingApi.fetchFn,
      checkRuntime: () => Promise.resolve(true),
    });
    expect(missingRes.exitCode).toBe(0);
    const missingReport = JSON.parse(missingRes.stdout) as DoctorReport;
    expect(missingReport.ok).toBe(true);
    expect(
      missingReport.findings.some(
        (f) =>
          f.code === "DOCTOR_BRANCH_PROTECTION_MISSING" &&
          f.status === "warn" &&
          f.message.includes("allow-unprotected-default-branch: true"),
      ),
    ).toBe(true);

    const forbiddenApi = createBranchProtectionDouble({
      allowAutoMerge: false,
      protectionStatus: 403,
      protectionBody: { message: "Upgrade to GitHub Pro or make this repository public to enable this feature" },
      rulesStatus: 403,
      rulesBody: { message: "Upgrade to GitHub Pro or make this repository public to enable this feature" },
    });
    const forbiddenRes = await runCliAsync(["doctor", "--profile", "ci", "--repo", forbiddenApi.repo, "--json"], {
      cwd: dir,
      env: { GITHUB_TOKEN: "test-readonly-audit-token" },
      fetchFn: forbiddenApi.fetchFn,
      checkRuntime: () => Promise.resolve(true),
    });
    expect(forbiddenRes.exitCode).toBe(0);
    const forbiddenReport = JSON.parse(forbiddenRes.stdout) as DoctorReport;
    expect(forbiddenReport.ok).toBe(true);
    expect(
      forbiddenReport.findings.some(
        (f) =>
          f.code === "DOCTOR_BRANCH_PROTECTION_UNREADABLE" &&
          f.status === "warn" &&
          f.message.includes("allow-unprotected-default-branch: true"),
      ),
    ).toBe(true);

    // allow_auto_merge: true MUST still fail even when branch protection returns 403!
    const forbiddenAutoMergeApi = createBranchProtectionDouble({
      allowAutoMerge: true,
      protectionStatus: 403,
      protectionBody: { message: "Upgrade to GitHub Pro" },
      rulesStatus: 403,
      rulesBody: { message: "Upgrade to GitHub Pro" },
    });
    const autoMergeRes = await runCliAsync(["doctor", "--profile", "ci", "--repo", forbiddenAutoMergeApi.repo, "--json"], {
      cwd: dir,
      env: { GITHUB_TOKEN: "test-readonly-audit-token" },
      fetchFn: forbiddenAutoMergeApi.fetchFn,
      checkRuntime: () => Promise.resolve(true),
    });
    expect(autoMergeRes.exitCode).toBe(1);
    const autoMergeReport = JSON.parse(autoMergeRes.stdout) as DoctorReport;
    expect(autoMergeReport.ok).toBe(false);
    expect(autoMergeReport.findings.some((f) => f.code === "DOCTOR_AUTO_MERGE_ENABLED" && f.status === "fail")).toBe(true);

    // Omitted allow_auto_merge in repo metadata surfaces an explicit DOCTOR_AUTO_MERGE_UNVERIFIABLE warning.
    const omittedAutoMergeApi = createBranchProtectionDouble({
      allowAutoMerge: "omit",
      protectionStatus: 403,
      protectionBody: { message: "Upgrade to GitHub Pro" },
      rulesStatus: 200,
      rulesBody: [],
    });
    const omittedRes = await runCliAsync(["doctor", "--profile", "ci", "--repo", omittedAutoMergeApi.repo, "--json"], {
      cwd: dir,
      env: { GITHUB_TOKEN: "test-readonly-audit-token" },
      fetchFn: omittedAutoMergeApi.fetchFn,
      checkRuntime: () => Promise.resolve(true),
    });
    expect(omittedRes.exitCode).toBe(0);
    const omittedReport = JSON.parse(omittedRes.stdout) as DoctorReport;
    expect(omittedReport.ok).toBe(true);
    expect(
      omittedReport.findings.some(
        (f) => f.code === "DOCTOR_AUTO_MERGE_UNVERIFIABLE" && f.status === "warn" && f.message.includes("could not be verified"),
      ),
    ).toBe(true);
  });
});
