import { describe, expect, it } from "vitest";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import {
  formatDoctorJson,
  formatDoctorReport,
  runDoctorAudit,
  type BranchProtectionSnapshot,
  type DoctorAuditInput,
} from "../src/core/doctor.ts";
import { antigravitySignIn, FAKE_REFRESH_TOKEN } from "./helpers/antigravity-sign-in.ts";

const makeValidConfigResult = (overrides: Record<string, unknown> = {}) => {
  const raw = {
    schemaVersion: 1,
    requireDistinctReviewer: true,
    checks: { command: "npm run check" },
    container: { runtime: "docker", image: "ghcr.io/example-org/sandcastle-runner-node24@sha256:1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef" },
    ...overrides,
  };
  const parsed = parseRunnerConfig(raw);
  if (!parsed.ok) throw new Error(`Expected valid test config: ${parsed.issues.map((i) => i.message).join("; ")}`);
  return {
    configLoadResult: { ok: true as const, config: parsed.config, sourcePath: "sandcastle-runner.config.json" },
    rawConfigText: JSON.stringify(raw, null, 2),
  };
};

const strictBranchProtection: BranchProtectionSnapshot = {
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
};

const safeWorkflow = {
  path: ".github/workflows/ci.yml",
  content: [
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
};

const makeHealthyInput = (overrides: Partial<DoctorAuditInput> = {}): DoctorAuditInput => {
  const { configLoadResult, rawConfigText } = makeValidConfigResult();
  return {
    profile: "ci",
    configLoadResult,
    rawConfigText,
    forbiddenConfigFiles: [],
    hostEnv: {},
    workflows: [safeWorkflow],
    branchProtection: strictBranchProtection,
    runtimeAvailable: true,
    ...overrides,
  };
};

describe("runDoctorAudit (pure core)", () => {
  it("passes cleanly with zero failures and zero warnings on a properly configured repository", () => {
    const report = runDoctorAudit(makeHealthyInput());
    expect(report.ok).toBe(true);
    expect(report.summary.fail).toBe(0);
    expect(report.summary.warn).toBe(0);
    expect(report.summary.pass).toBeGreaterThanOrEqual(6);

    const formatted = formatDoctorReport(report);
    expect(formatted).toContain("PASS");
    expect(formatted).toContain("DOCTOR_CONFIG_OK");
    expect(formatted).toContain("DOCTOR_BRANCH_PROTECTION_OK");

    const json = JSON.parse(formatDoctorJson(report)) as { ok: boolean; summary: { fail: number } };
    expect(json.ok).toBe(true);
    expect(json.summary.fail).toBe(0);
  });

  it("checks pull_request guards against the runner's branch prefix", () => {
    const guarded = {
      path: ".github/workflows/preview.yml",
      content: [
        "on: pull_request",
        "jobs:",
        "  preview:",
        "    if: \"!startsWith(github.head_ref, 'bots/')\"",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      - run: ./preview.sh",
        "        env:",
        "          TOKEN: ${{ secrets.PREVIEW_TOKEN }}",
      ].join("\n"),
    };
    const custom = runDoctorAudit(makeHealthyInput({ workflows: [guarded], branchPrefix: "bots/" }));
    expect(custom.summary).toMatchObject({ fail: 0, warn: 1 });
    expect(custom.findings.some((f) => f.code === "DOCTOR_WORKFLOW_GUARDED_PR_SECRETS")).toBe(true);
    expect(runDoctorAudit(makeHealthyInput({ workflows: [guarded] })).summary.fail).toBe(1);
  });

  it("flags missing config, forbidden .factory/ config files, and disabled distinct reviewer invariant", () => {
    const missing = runDoctorAudit(
      makeHealthyInput({
        configLoadResult: {
          ok: false,
          issues: [{ code: "CONFIG_NOT_FOUND", path: "", message: "No config file found." }],
        },
        rawConfigText: undefined,
      }),
    );
    expect(missing.ok).toBe(false);
    expect(missing.findings.some((f) => f.status === "fail" && f.code === "DOCTOR_CONFIG_MISSING")).toBe(true);

    const forbidden = runDoctorAudit(
      makeHealthyInput({
        forbiddenConfigFiles: [".factory/sandcastle-runner.config.json"],
      }),
    );
    expect(forbidden.ok).toBe(false);
    expect(forbidden.findings.some((f) => f.status === "fail" && f.code === "DOCTOR_CONFIG_FORBIDDEN_PATH")).toBe(true);

    const { configLoadResult, rawConfigText } = makeValidConfigResult({ requireDistinctReviewer: false });
    const distinctDisabled = runDoctorAudit(makeHealthyInput({ configLoadResult, rawConfigText }));
    expect(distinctDisabled.ok).toBe(false);
    expect(distinctDisabled.findings.some((f) => f.status === "fail" && f.code === "DOCTOR_DISTINCT_REVIEWER_DISABLED")).toBe(true);
  });

  it("flags missing check commands and warns on trivial no-op check commands", () => {
    const { configLoadResult: noChecksConfig, rawConfigText: noChecksRaw } = makeValidConfigResult({ checks: {} });
    const missingChecks = runDoctorAudit(
      makeHealthyInput({ configLoadResult: noChecksConfig, rawConfigText: noChecksRaw }),
    );
    expect(missingChecks.ok).toBe(false);
    expect(missingChecks.findings.some((f) => f.status === "fail" && f.code === "DOCTOR_CHECKS_MISSING")).toBe(true);

    const { configLoadResult: trivialConfig, rawConfigText: trivialRaw } = makeValidConfigResult({
      checks: { command: "true" },
    });
    const trivialChecks = runDoctorAudit(
      makeHealthyInput({ configLoadResult: trivialConfig, rawConfigText: trivialRaw }),
    );
    expect(trivialChecks.ok).toBe(true);
    expect(trivialChecks.findings.some((f) => f.status === "warn" && f.code === "DOCTOR_CHECKS_TRIVIAL")).toBe(true);
  });

  it("flags ambiguous dual credentials, swapped Claude tokens, .sandcastle/.env blank-valued host keys, and CI credential coexistence without leaking secrets", () => {
    const fakeOat = ["sk", "ant", "oat01-secretvalue123456"].join("-");
    const fakeApi = ["sk", "ant", "api03-secretvalue654321"].join("-");

    const ambiguous = runDoctorAudit(
      makeHealthyInput({
        hostEnv: {
          SANDCASTLE_CLAUDE_API_KEY: fakeApi,
          SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: fakeOat,
        },
      }),
    );
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.findings.some((f) => f.status === "fail" && f.code === "DOCTOR_CREDENTIALS_AMBIGUOUS")).toBe(true);
    const rendered = formatDoctorReport(ambiguous, [fakeApi, fakeOat]);
    expect(rendered).not.toContain(fakeApi);
    expect(rendered).not.toContain(fakeOat);

    const swapped = runDoctorAudit(
      makeHealthyInput({
        hostEnv: {
          SANDCASTLE_CLAUDE_API_KEY: fakeOat,
        },
      }),
    );
    expect(swapped.ok).toBe(false);
    expect(swapped.findings.some((f) => f.status === "fail" && f.code === "DOCTOR_CREDENTIALS_SWAPPED")).toBe(true);

    const blankHostKeyEnvFile = runDoctorAudit(
      makeHealthyInput({
        sandboxEnvContent: "NODE_ENV=test\nGITHUB_TOKEN=\nexport ANTHROPIC_API_KEY=\n",
        gitignoreContent: "node_modules/\n",
      }),
    );
    expect(blankHostKeyEnvFile.ok).toBe(false);
    expect(blankHostKeyEnvFile.findings.some((f) => f.status === "fail" && f.code === "DOCTOR_SANDBOX_ENV_FORBIDDEN_KEY")).toBe(true);
    expect(blankHostKeyEnvFile.findings.some((f) => f.status === "warn" && f.code === "DOCTOR_ENV_GITIGNORE_MISSING")).toBe(true);

    const ciCoexistence = runDoctorAudit(
      makeHealthyInput({
        profile: "ci",
        hostEnv: {
          SANDCASTLE_APP_PRIVATE_KEY: "dummy-app-key-for-test",
          SANDCASTLE_CLAUDE_API_KEY: fakeApi,
        },
      }),
    );
    expect(ciCoexistence.ok).toBe(false);
    expect(ciCoexistence.findings.some((f) => f.status === "fail" && f.code === "DOCTOR_CREDENTIALS_FORBIDDEN_COEXISTENCE")).toBe(true);
  });

  it("audits the Antigravity subscription credential without leaking it", () => {
    const codesFor = (hostEnv: Record<string, string>): string[] => {
      const report = runDoctorAudit(makeHealthyInput({ hostEnv }));
      expect(JSON.stringify(report)).not.toContain(FAKE_REFRESH_TOKEN);
      return report.findings.filter((f) => f.status === "fail").map((f) => f.code);
    };
    const signIn = antigravitySignIn();
    expect(codesFor({ SANDCASTLE_ANTIGRAVITY_SUBSCRIPTION_TOKEN: signIn })).not.toContain("DOCTOR_CREDENTIALS_SWAPPED");
    expect(codesFor({ SANDCASTLE_ANTIGRAVITY_SUBSCRIPTION_TOKEN: FAKE_REFRESH_TOKEN })).toContain("DOCTOR_CREDENTIALS_SWAPPED");
    expect(codesFor({ SANDCASTLE_ANTIGRAVITY_API_KEY: signIn })).toContain("DOCTOR_CREDENTIALS_SWAPPED");
    expect(codesFor({ SANDCASTLE_ANTIGRAVITY_API_KEY: "key", SANDCASTLE_ANTIGRAVITY_SUBSCRIPTION_TOKEN: signIn })).toContain(
      "DOCTOR_CREDENTIALS_AMBIGUOUS",
    );
  });

  it("audits branch protection for human-only merges, admin bypass, auto-merge, rulesets, and offline/local modes", () => {
    const unprotected = runDoctorAudit(
      makeHealthyInput({
        branchProtection: {
          kind: "checked",
          repo: "example-org/example-repo",
          defaultBranch: "main",
          allowAutoMerge: true,
          classic: null,
          rulesets: [],
        },
      }),
    );
    expect(unprotected.ok).toBe(false);
    expect(unprotected.findings.some((f) => f.code === "DOCTOR_AUTO_MERGE_ENABLED" && f.status === "fail")).toBe(true);
    expect(unprotected.findings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_MISSING" && f.status === "fail")).toBe(true);

    const bypassable = runDoctorAudit(
      makeHealthyInput({
        branchProtection: {
          kind: "checked",
          repo: "example-org/example-repo",
          defaultBranch: "main",
          allowAutoMerge: false,
          classic: {
            requiredApprovingReviewCount: 0,
            dismissStaleReviews: false,
            enforceAdmins: false,
            allowForcePushes: true,
            allowDeletions: true,
            hasBypassAllowances: true,
          },
          rulesets: [],
        },
      }),
    );
    const bypassCodes = new Set(bypassable.findings.filter((f) => f.status === "fail").map((f) => f.code));
    expect(bypassCodes).toEqual(
      new Set([
        "DOCTOR_BRANCH_PROTECTION_NO_HUMAN_REVIEW",
        "DOCTOR_BRANCH_PROTECTION_ADMIN_BYPASS",
        "DOCTOR_BRANCH_PROTECTION_BYPASS_ALLOWED",
        "DOCTOR_BRANCH_PROTECTION_FORCE_PUSH_ALLOWED",
        "DOCTOR_BRANCH_PROTECTION_DELETION_ALLOWED",
      ]),
    );

    const strictRuleset = runDoctorAudit(
      makeHealthyInput({
        branchProtection: {
          kind: "checked",
          repo: "example-org/example-repo",
          defaultBranch: "main",
          allowAutoMerge: false,
          classic: null,
          rulesets: [
            {
              requiredApprovingReviewCount: 1,
              blocksForcePush: true,
              blocksDeletion: true,
              hasBypassActors: false,
            },
          ],
        },
      }),
    );
    expect(strictRuleset.ok).toBe(true);
    expect(strictRuleset.findings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_OK" && f.status === "pass")).toBe(true);

    const offline = runDoctorAudit(
      makeHealthyInput({
        profile: "local",
        branchProtection: { kind: "skipped-offline" },
      }),
    );
    expect(offline.ok).toBe(true);
    expect(offline.findings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_SKIPPED_OFFLINE" && f.status === "warn")).toBe(true);

    const missingTokenInCi = runDoctorAudit(
      makeHealthyInput({
        profile: "ci",
        branchProtection: { kind: "missing-token", reason: "GITHUB_TOKEN is not set." },
      }),
    );
    expect(missingTokenInCi.ok).toBe(false);
    expect(missingTokenInCi.findings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_NO_TOKEN" && f.status === "fail")).toBe(true);
  });

  it("downgrades missing and HTTP 403 branch protection to warnings when allowUnprotectedDefaultBranch is true while keeping allowAutoMerge as fail", () => {
    const { configLoadResult, rawConfigText } = makeValidConfigResult({ allowUnprotectedDefaultBranch: true });

    const missingDowngraded = runDoctorAudit(
      makeHealthyInput({
        configLoadResult,
        rawConfigText,
        branchProtection: {
          kind: "checked",
          repo: "example-org/example-repo",
          defaultBranch: "main",
          allowAutoMerge: false,
          classic: null,
          rulesets: [],
        },
      }),
    );
    expect(missingDowngraded.ok).toBe(true);
    expect(missingDowngraded.summary.fail).toBe(0);
    const missingFinding = missingDowngraded.findings.find((f) => f.code === "DOCTOR_BRANCH_PROTECTION_MISSING");
    expect(missingFinding?.status).toBe("warn");
    expect(missingFinding?.message).toContain("allow-unprotected-default-branch: true");
    expect(missingDowngraded.findings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_OK")).toBe(false);

    const forbidden403Downgraded = runDoctorAudit(
      makeHealthyInput({
        configLoadResult,
        rawConfigText,
        branchProtection: {
          kind: "unreadable",
          repo: "example-org/example-repo",
          defaultBranch: "main",
          allowAutoMerge: false,
          status: 403,
          message: "Upgrade to GitHub Pro or make this repository public to enable this feature",
        },
      }),
    );
    expect(forbidden403Downgraded.ok).toBe(true);
    expect(forbidden403Downgraded.summary.fail).toBe(0);
    const forbiddenFinding = forbidden403Downgraded.findings.find((f) => f.code === "DOCTOR_BRANCH_PROTECTION_UNREADABLE");
    expect(forbiddenFinding?.status).toBe("warn");
    expect(forbiddenFinding?.message).toContain("allow-unprotected-default-branch: true");

    // Non-403 unreadable errors still fail closed.
    const serverError500 = runDoctorAudit(
      makeHealthyInput({
        configLoadResult,
        rawConfigText,
        branchProtection: {
          kind: "unreadable",
          repo: "example-org/example-repo",
          status: 500,
          message: "Internal Server Error",
        },
      }),
    );
    expect(serverError500.ok).toBe(false);
    expect(serverError500.findings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_UNREADABLE" && f.status === "fail")).toBe(true);

    // allowAutoMerge: true ALWAYS remains fail, both when protection is missing AND when protection API returns 403!
    const autoMergeMissing = runDoctorAudit(
      makeHealthyInput({
        configLoadResult,
        rawConfigText,
        branchProtection: {
          kind: "checked",
          repo: "example-org/example-repo",
          defaultBranch: "main",
          allowAutoMerge: true,
          classic: null,
          rulesets: [],
        },
      }),
    );
    expect(autoMergeMissing.ok).toBe(false);
    expect(autoMergeMissing.findings.some((f) => f.code === "DOCTOR_AUTO_MERGE_ENABLED" && f.status === "fail")).toBe(true);
    expect(autoMergeMissing.findings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_MISSING" && f.status === "warn")).toBe(true);

    const autoMerge403 = runDoctorAudit(
      makeHealthyInput({
        configLoadResult,
        rawConfigText,
        branchProtection: {
          kind: "unreadable",
          repo: "example-org/example-repo",
          defaultBranch: "main",
          allowAutoMerge: true,
          status: 403,
          message: "Upgrade to GitHub Pro",
        },
      }),
    );
    expect(autoMerge403.ok).toBe(false);
    expect(autoMerge403.findings.some((f) => f.code === "DOCTOR_AUTO_MERGE_ENABLED" && f.status === "fail")).toBe(true);
    expect(autoMerge403.findings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_UNREADABLE" && f.status === "warn")).toBe(true);
  });

  it("audits container runtime availability, image pinning, egress policy, and project Dockerfile safety", () => {
    const unavailable = runDoctorAudit(makeHealthyInput({ runtimeAvailable: false }));
    expect(unavailable.ok).toBe(false);
    expect(unavailable.findings.some((f) => f.code === "DOCTOR_CONTAINER_RUNTIME_UNAVAILABLE" && f.status === "fail")).toBe(true);

    const { configLoadResult: noImageConfig, rawConfigText: noImageRaw } = makeValidConfigResult({
      container: { runtime: "docker" },
    });
    const rootDockerfile = runDoctorAudit(
      makeHealthyInput({
        configLoadResult: noImageConfig,
        rawConfigText: noImageRaw,
        dockerfile: {
          path: ".sandcastle/Dockerfile",
          content: "FROM node:24-slim\nUSER root\nENTRYPOINT [\"sleep\", \"infinity\"]\n",
        },
      }),
    );
    expect(rootDockerfile.ok).toBe(false);
    expect(rootDockerfile.findings.some((f) => f.code === "DOCTOR_DOCKERFILE_ROOT_USER" && f.status === "fail")).toBe(true);
    expect(rootDockerfile.findings.some((f) => f.code === "DOCTOR_DOCKERFILE_NO_HARNESS_BINARIES" && f.status === "warn")).toBe(true);

    // When container.image explicitly points to a custom prebuilt image (e.g. GHCR),
    // do not warn with DOCTOR_DOCKERFILE_NO_HARNESS_BINARIES on .sandcastle/Dockerfile.
    const prebuiltWithDockerfile = runDoctorAudit(
      makeHealthyInput({
        dockerfile: {
          path: ".sandcastle/Dockerfile",
          content: "FROM node:24-slim\nUSER 1000:1000\nENTRYPOINT [\"sleep\", \"infinity\"]\n",
        },
      }),
    );
    expect(prebuiltWithDockerfile.ok).toBe(true);
    expect(prebuiltWithDockerfile.findings.some((f) => f.code === "DOCTOR_DOCKERFILE_NO_HARNESS_BINARIES")).toBe(false);

    const { configLoadResult: looseContainer, rawConfigText: looseRaw } = makeValidConfigResult({
      container: {
        runtime: "docker",
        image: "my-custom-image:latest",
        resources: { memory: "512m", pidsLimit: 128 },
        egress: { profile: "unrestricted" },
      },
    });
    const containerWarnings = runDoctorAudit(makeHealthyInput({ configLoadResult: looseContainer, rawConfigText: looseRaw }));
    expect(containerWarnings.ok).toBe(true);
    const warnCodes = new Set(containerWarnings.findings.filter((f) => f.status === "warn").map((f) => f.code));
    expect(warnCodes.has("DOCTOR_CONTAINER_IMAGE_UNPINNED")).toBe(true);
    expect(warnCodes.has("DOCTOR_CONTAINER_LOW_RESOURCES")).toBe(true);
    expect(warnCodes.has("DOCTOR_CONTAINER_EGRESS_UNRESTRICTED")).toBe(true);
  });

  it("audits the pr-writer role for credential mode mismatch, missing provider credential, and missing assignment", () => {
    const fakeApi = ["sk", "ant", "api03-secretvalue654321"].join("-");
    const { configLoadResult: crossProviderConfig, rawConfigText } = makeValidConfigResult({
      roles: {
        implement: { preset: "claude-opus" },
        fix: { preset: "claude-opus" },
        review: { preset: "claude-fable" },
        "pr-writer": { preset: "codex-luna" },
      },
      verifiedCapabilities: { requireVerifiedModels: false },
    });

    // Claude key is set, but pr-writer uses codex and has no codex credential -> caught by doctor.
    const missingPrWriterCred = runDoctorAudit(
      makeHealthyInput({
        configLoadResult: crossProviderConfig,
        rawConfigText,
        hostEnv: { SANDCASTLE_CLAUDE_API_KEY: fakeApi },
      }),
    );
    expect(missingPrWriterCred.ok).toBe(false);
    expect(
      missingPrWriterCred.findings.some(
        (f) => f.status === "fail" && f.code === "DOCTOR_CREDENTIALS_MISSING" && f.message.includes("pr-writer"),
      ),
    ).toBe(true);

    // Default subscription implementer inherits subscription for pr-writer -> passes when subscription token is set.
    const fakeOat = ["sk", "ant", "oat01-secretvalue123456"].join("-");
    const { configLoadResult: subConfig, rawConfigText: subRaw } = makeValidConfigResult({
      roles: {
        implement: { preset: "claude-opus", credentialMode: "subscription" },
        fix: { preset: "claude-opus", credentialMode: "subscription" },
        review: { preset: "claude-fable", credentialMode: "subscription" },
      },
    });
    const subOk = runDoctorAudit(
      makeHealthyInput({
        configLoadResult: subConfig,
        rawConfigText: subRaw,
        hostEnv: { SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: fakeOat },
      }),
    );
    expect(subOk.ok).toBe(true);
  });
});
