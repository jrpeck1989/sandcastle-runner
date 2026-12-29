/**
 * Pure repository safety auditor for `sandcastle-runner doctor`.
 *
 * Audits six safety domains before permitting live automated writes:
 *   1. Config validity, location (outside `.factory/`), and distinct reviewer invariant
 *   2. Verification check command configuration
 *   3. Credential hygiene (dual-credential ambiguity, `.sandcastle/.env` blank-valued host keys, forbidden tokens)
 *   4. GitHub Actions workflow safety (branch-push, same-repo PR, `pull_request_target`, `secrets: inherit`)
 *   5. Default branch protection & human-only merge enforcement (with clear offline/local handling)
 *   6. Container runtime / harness image & Dockerfile configuration sanity
 */
import type { ConfigIssue, ResolvedRunnerConfig } from "./config-schema.ts";
import { allProviderCredentialNames, validateProviderCredentialValue } from "./credential-guard.ts";
import { checkSandboxEnvFile, GITHUB_APP_KEYS } from "./env-guard.ts";
import { isIgnoredInDirectory } from "./gitignore.ts";
import { parseDockerfileInstructions } from "./harness-binaries.ts";
import {
  getDefaultRegistry,
  HARNESS_IDS,
  sameUnderlyingModel,
  type CredentialMode,
  type HarnessRegistry,
} from "./harness-registry.ts";
import { sanitise, secretValuesFrom } from "./redaction.ts";
import { auditWorkflows, type WorkflowFileInput, type WorkflowFindingCode } from "./workflow-audit.ts";

export type DoctorProfile = "ci" | "local";
export type DoctorStatus = "pass" | "warn" | "fail";
export type DoctorCategory =
  | "config"
  | "checks"
  | "credentials"
  | "workflows"
  | "branch-protection"
  | "container";

export type DoctorReasonCode =
  | WorkflowFindingCode
  | "DOCTOR_CONFIG_OK"
  | "DOCTOR_CONFIG_MISSING"
  | "DOCTOR_CONFIG_AMBIGUOUS"
  | "DOCTOR_CONFIG_FORBIDDEN_PATH"
  | "DOCTOR_CONFIG_INVALID"
  | "DOCTOR_CONFIG_EMBEDDED_SECRET"
  | "DOCTOR_DISTINCT_REVIEWER_DISABLED"
  | "DOCTOR_REVIEWER_NOT_DISTINCT"
  | "DOCTOR_CHECKS_OK"
  | "DOCTOR_CHECKS_MISSING"
  | "DOCTOR_CHECKS_TRIVIAL"
  | "DOCTOR_CREDENTIALS_OK"
  | "DOCTOR_CREDENTIALS_MISSING"
  | "DOCTOR_CREDENTIALS_AMBIGUOUS"
  | "DOCTOR_CREDENTIALS_SWAPPED"
  | "DOCTOR_CREDENTIALS_MODE_MISMATCH"
  | "DOCTOR_CREDENTIALS_FORBIDDEN_TOKEN"
  | "DOCTOR_CREDENTIALS_FORBIDDEN_COEXISTENCE"
  | "DOCTOR_SANDBOX_ENV_FORBIDDEN_KEY"
  | "DOCTOR_ENV_GITIGNORE_MISSING"
  | "DOCTOR_BRANCH_PROTECTION_OK"
  | "DOCTOR_BRANCH_PROTECTION_MISSING"
  | "DOCTOR_BRANCH_PROTECTION_NO_HUMAN_REVIEW"
  | "DOCTOR_BRANCH_PROTECTION_ADMIN_BYPASS"
  | "DOCTOR_BRANCH_PROTECTION_BYPASS_ALLOWED"
  | "DOCTOR_BRANCH_PROTECTION_FORCE_PUSH_ALLOWED"
  | "DOCTOR_BRANCH_PROTECTION_DELETION_ALLOWED"
  | "DOCTOR_BRANCH_PROTECTION_STALE_REVIEWS"
  | "DOCTOR_AUTO_MERGE_ENABLED"
  | "DOCTOR_AUTO_MERGE_UNVERIFIABLE"
  | "DOCTOR_BRANCH_PROTECTION_UNREADABLE"
  | "DOCTOR_BRANCH_PROTECTION_NO_TOKEN"
  | "DOCTOR_BRANCH_PROTECTION_SKIPPED_OFFLINE"
  | "DOCTOR_BRANCH_PROTECTION_SKIPPED_LOCAL"
  | "DOCTOR_CONTAINER_OK"
  | "DOCTOR_CONTAINER_RUNTIME_UNAVAILABLE"
  | "DOCTOR_CONTAINER_IMAGE_DEFAULT"
  | "DOCTOR_CONTAINER_IMAGE_UNPINNED"
  | "DOCTOR_CONTAINER_LOW_RESOURCES"
  | "DOCTOR_CONTAINER_EGRESS_UNRESTRICTED"
  | "DOCTOR_DOCKERFILE_ROOT_USER"
  | "DOCTOR_DOCKERFILE_EMBEDDED_SECRET"
  | "DOCTOR_DOCKERFILE_NO_HARNESS_BINARIES";

export interface DoctorFinding {
  readonly id: string;
  readonly category: DoctorCategory;
  readonly status: DoctorStatus;
  readonly code: DoctorReasonCode;
  readonly message: string;
  readonly remediation?: string;
  readonly location?: string;
}

export interface DoctorSummary {
  readonly pass: number;
  readonly warn: number;
  readonly fail: number;
  readonly total: number;
}

export interface DoctorReport {
  readonly schemaVersion: 1;
  readonly ok: boolean;
  readonly profile: DoctorProfile;
  readonly summary: DoctorSummary;
  readonly findings: readonly DoctorFinding[];
}

export interface ClassicBranchProtection {
  readonly requiredApprovingReviewCount: number;
  readonly dismissStaleReviews: boolean;
  readonly enforceAdmins: boolean;
  readonly allowForcePushes: boolean;
  readonly allowDeletions: boolean;
  readonly hasBypassAllowances: boolean;
}

export interface BranchRulesetSummary {
  readonly requiredApprovingReviewCount: number;
  readonly blocksForcePush: boolean;
  readonly blocksDeletion: boolean;
  readonly hasBypassActors: boolean;
}

export type AutoMergeSetting = boolean | "unknown";

export type BranchProtectionSnapshot =
  | {
      readonly kind: "checked";
      readonly repo: string;
      readonly defaultBranch: string;
      readonly allowAutoMerge: AutoMergeSetting;
      readonly classic: ClassicBranchProtection | null;
      readonly rulesets: readonly BranchRulesetSummary[];
    }
  | {
      readonly kind: "unreadable";
      readonly repo: string;
      readonly status: number;
      readonly message: string;
      readonly defaultBranch?: string;
      readonly allowAutoMerge?: AutoMergeSetting;
      /** True when the HTTP error was a GitHub rate-limit response (never downgraded). */
      readonly rateLimited?: boolean;
      /** Where the API read failed; failures reading repository metadata itself are never downgraded. */
      readonly scope?: "repo" | "branch-protection";
    }
  | { readonly kind: "missing-token"; readonly reason: string }
  | { readonly kind: "skipped-offline" }
  | { readonly kind: "skipped-local"; readonly reason: string };

export interface EvaluateBranchProtectionOptions {
  /**
   * When true, downgrades missing, HTTP 403 unreadable, and non-strict branch
   * protection findings from `fail` to `warn` with explicit risk copy.
   * `allowAutoMerge: true` ALWAYS remains a hard `fail` whenever readable.
   */
  readonly allowUnprotectedDefaultBranch?: boolean;
  /** When true (e.g. `doctor`), notes that CI runs also require workflow input `allow-unprotected-default-branch: true`. */
  readonly includeCiWorkflowHint?: boolean;
}

export type DoctorConfigInput =
  | { readonly ok: true; readonly config: ResolvedRunnerConfig; readonly sourcePath?: string }
  | { readonly ok: false; readonly issues: readonly ConfigIssue[]; readonly sourcePath?: string };

export interface DockerfileInput {
  readonly path: string;
  readonly content: string;
}

export interface DoctorAuditInput {
  readonly profile: DoctorProfile;
  readonly configLoadResult: DoctorConfigInput;
  readonly rawConfigText?: string | undefined;
  readonly forbiddenConfigFiles: readonly string[];
  readonly sandboxEnvContent?: string | undefined;
  /** The root `.gitignore`. */
  readonly gitignoreContent?: string | undefined;
  /** `.sandcastle/.gitignore`. */
  readonly sandboxGitignoreContent?: string | undefined;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly workflows: readonly WorkflowFileInput[];
  /** Runner branch prefix, if the queue policy overrides the default. */
  readonly branchPrefix?: string | undefined;
  readonly dockerfile?: DockerfileInput | undefined;
  readonly branchProtection: BranchProtectionSnapshot;
  readonly runtimeAvailable?: boolean | undefined;
  readonly registry?: HarnessRegistry | undefined;
}

const MEMORY_PATTERN = /^(\d+)([kmg])$/i;
const ONE_GIB = 1024 * 1024 * 1024;
const GITHUB_TOKEN_VALUE_PATTERN = /^(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})$/;
const CLASSIC_PAT_PATTERN = /^ghp_[A-Za-z0-9]{20,}$/;
const TRIVIAL_CHECK_PATTERN = /^(?:true|:|echo(?:\s+[^&|;]+)?)$/i;

const hasValue = (value: string | undefined): value is string => value !== undefined && value.trim() !== "";

const parseMemoryBytes = (value: string): number | undefined => {
  const match = MEMORY_PATTERN.exec(value.trim());
  if (match === null) return undefined;
  const amount = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  if (unit === "k") return amount * 1024;
  if (unit === "m") return amount * 1024 * 1024;
  if (unit === "g") return amount * 1024 * 1024 * 1024;
  return undefined;
};

const containsEmbeddedSecretLiteral = (text: string): boolean => {
  const cleaned = text.replace(/\r\n/g, "\n");
  return sanitise(cleaned, [], cleaned.length + 100) !== cleaned;
};

const auditConfig = (input: DoctorAuditInput, findings: DoctorFinding[]): ResolvedRunnerConfig | undefined => {
  let hasConfigFailure = false;

  for (const forbiddenFile of input.forbiddenConfigFiles) {
    hasConfigFailure = true;
    findings.push({
      id: `config.forbidden.${forbiddenFile}`,
      category: "config",
      status: "fail",
      code: "DOCTOR_CONFIG_FORBIDDEN_PATH",
      location: forbiddenFile,
      message: `Forbidden runner configuration file detected at "${forbiddenFile}". Runner configuration must live outside ".factory/".`,
      remediation: `Move "${forbiddenFile}" to "sandcastle-runner.config.json" at the repository root and delete the copy inside ".factory/".`,
    });
  }

  if (input.rawConfigText !== undefined && containsEmbeddedSecretLiteral(input.rawConfigText)) {
    hasConfigFailure = true;
    findings.push({
      id: "config.embedded-secret",
      category: "config",
      status: "fail",
      code: "DOCTOR_CONFIG_EMBEDDED_SECRET",
      ...(input.configLoadResult.sourcePath !== undefined ? { location: input.configLoadResult.sourcePath } : {}),
      message: "Configuration file appears to contain an embedded secret or token literal.",
      remediation: "Remove all secret literals from configuration files and supply credentials strictly via protected environment variables.",
    });
  }

  if (!input.configLoadResult.ok) {
    for (let index = 0; index < input.configLoadResult.issues.length; index += 1) {
      const issue = input.configLoadResult.issues[index];
      if (issue === undefined) continue;

      let code: DoctorReasonCode = "DOCTOR_CONFIG_INVALID";
      let remediation = "Fix the configuration schema error and re-run `sandcastle-runner doctor`.";
      if (issue.code === "CONFIG_NOT_FOUND") {
        code = "DOCTOR_CONFIG_MISSING";
        remediation = "Run `sandcastle-runner init` to scaffold a valid `sandcastle-runner.config.json` at the repository root.";
      } else if (issue.code === "CONFIG_FORBIDDEN_PATH") {
        code = "DOCTOR_CONFIG_FORBIDDEN_PATH";
        remediation = "Place runner configuration at the repository root (`sandcastle-runner.config.json`), outside `.factory/`.";
      } else if (issue.code === "CONFIG_AMBIGUOUS_FILES") {
        code = "DOCTOR_CONFIG_AMBIGUOUS";
        remediation = "Keep only one configuration file at the repository root (`sandcastle-runner.config.json` or `.sandcastle-runner.json`).";
      } else if (issue.code === "CONFIG_REVIEWER_NOT_DISTINCT") {
        code = "DOCTOR_REVIEWER_NOT_DISTINCT";
        remediation = "Assign a different underlying model to `roles.review` than `roles.implement` and `roles.fix`.";
      }

      findings.push({
        id: `config.issue.${index}`,
        category: "config",
        status: "fail",
        code,
        ...(input.configLoadResult.sourcePath !== undefined ? { location: input.configLoadResult.sourcePath } : {}),
        message: `[${issue.code}] ${issue.path || "<root>"}: ${issue.message}`,
        remediation,
      });
    }
    return undefined;
  }

  const { config, sourcePath } = input.configLoadResult;

  if (!config.requireDistinctReviewer) {
    hasConfigFailure = true;
    findings.push({
      id: "config.distinct-reviewer-disabled",
      category: "config",
      status: "fail",
      code: "DOCTOR_DISTINCT_REVIEWER_DISABLED",
      ...(sourcePath !== undefined ? { location: sourcePath } : {}),
      message: "`requireDistinctReviewer` is set to false, allowing the same underlying model to review and approve its own changes.",
      remediation: "Set `requireDistinctReviewer: true` and configure `roles.review` with an underlying model distinct from `roles.implement` and `roles.fix`.",
    });
  } else {
    const reviewerModel = config.roles.review.underlyingModel;
    if (
      sameUnderlyingModel(config.roles.implement.underlyingModel, reviewerModel) ||
      sameUnderlyingModel(config.roles.fix.underlyingModel, reviewerModel)
    ) {
      hasConfigFailure = true;
      findings.push({
        id: "config.reviewer-not-distinct",
        category: "config",
        status: "fail",
        code: "DOCTOR_REVIEWER_NOT_DISTINCT",
        ...(sourcePath !== undefined ? { location: sourcePath } : {}),
        message: `Independent reviewer model "${config.roles.review.modelId}" matches the implementer or fixer underlying model ("${reviewerModel}").`,
        remediation: "Configure `roles.review` with a distinct underlying model.",
      });
    }
  }

  if (config.prCopyMode === "llm" && config.roles["pr-writer"] === undefined) {
    hasConfigFailure = true;
    findings.push({
      id: "config.pr-writer-missing",
      category: "config",
      status: "fail",
      code: "DOCTOR_CONFIG_INVALID",
      ...(sourcePath !== undefined ? { location: sourcePath } : {}),
      message: '`prCopyMode` is "llm", but no `roles["pr-writer"]` model assignment was resolved.',
      remediation: 'Configure `roles["pr-writer"]` or set `prCopyMode: "deterministic"`.',
    });
  }

  if (!hasConfigFailure) {
    const prWriterSummary =
      config.prCopyMode === "llm" && config.roles["pr-writer"] !== undefined
        ? `, pr-writer: ${config.roles["pr-writer"].modelId}`
        : ", prCopyMode: deterministic";
    findings.push({
      id: "config.ok",
      category: "config",
      status: "pass",
      code: "DOCTOR_CONFIG_OK",
      ...(sourcePath !== undefined ? { location: sourcePath } : {}),
      message: `Configuration is valid (${sourcePath ?? "defaults"}), outside ".factory/", with distinct reviewer enforced (${config.roles.implement.modelId} -> ${config.roles.review.modelId}${prWriterSummary}).`,
    });
  }

  return config;
};

const auditChecks = (config: ResolvedRunnerConfig | undefined, findings: DoctorFinding[]): void => {
  if (config === undefined) {
    findings.push({
      id: "checks.missing-config",
      category: "checks",
      status: "fail",
      code: "DOCTOR_CHECKS_MISSING",
      message: "Cannot verify project check commands because configuration failed to load.",
      remediation: "Create a valid `sandcastle-runner.config.json` with a non-empty `checks.command`.",
    });
    return;
  }

  const command = config.checks.command?.trim() ?? "";
  if (command === "") {
    findings.push({
      id: "checks.missing",
      category: "checks",
      status: "fail",
      code: "DOCTOR_CHECKS_MISSING",
      message: "No verification check command (`checks.command`) is configured.",
      remediation: 'Set `checks.command` in `sandcastle-runner.config.json` (for example, "npm run check", "pytest", or "go test ./...").',
    });
    return;
  }

  if (TRIVIAL_CHECK_PATTERN.test(command)) {
    findings.push({
      id: "checks.trivial",
      category: "checks",
      status: "warn",
      code: "DOCTOR_CHECKS_TRIVIAL",
      message: `Configured check command "${command}" looks like a no-op and does not verify repository behaviour.`,
      remediation: "Configure `checks.command` to run your real typecheck, lint, build, and test suite.",
    });
  }

  findings.push({
    id: "checks.ok",
    category: "checks",
    status: "pass",
    code: "DOCTOR_CHECKS_OK",
    message: `Verification check command configured: "${command}" (timeout ${config.checks.timeoutMs}ms).`,
  });
};

const auditCredentials = (
  input: DoctorAuditInput,
  config: ResolvedRunnerConfig | undefined,
  findings: DoctorFinding[],
): void => {
  const registry = config?.registry ?? input.registry ?? getDefaultRegistry();
  let hasCredentialFailure = false;

  // 1. Inspect `.sandcastle/.env` (catches blank-valued host keys like `GITHUB_TOKEN=` and `export KEY=`).
  const sandboxEnvProblems = checkSandboxEnvFile(input.sandboxEnvContent, registry);
  for (let index = 0; index < sandboxEnvProblems.length; index += 1) {
    const problem = sandboxEnvProblems[index];
    if (problem === undefined) continue;
    hasCredentialFailure = true;
    findings.push({
      id: `credentials.sandbox-env.${index}`,
      category: "credentials",
      status: "fail",
      code: "DOCTOR_SANDBOX_ENV_FORBIDDEN_KEY",
      location: ".sandcastle/.env",
      message: problem,
      remediation: "Remove forbidden, host-only, provider, and secret-like keys (including blank-valued lines) from `.sandcastle/.env`.",
    });
  }

  if (input.sandboxEnvContent !== undefined) {
    if (!isIgnoredInDirectory(".sandcastle", ".env", input.gitignoreContent, input.sandboxGitignoreContent)) {
      findings.push({
        id: "credentials.gitignore",
        category: "credentials",
        status: "warn",
        code: "DOCTOR_ENV_GITIGNORE_MISSING",
        location: ".gitignore",
        message: "`.sandcastle/.env` exists, but neither `.gitignore` nor `.sandcastle/.gitignore` ignores it.",
        remediation:
          "Add `.sandcastle/.env` to `.gitignore` (or `.env` to `.sandcastle/.gitignore`), with no later `!` rule that re-includes it, so local environment overrides are never committed.",
      });
    }
  }

  // 2. Check every harness for ambiguous dual credentials, swapped prefixes, or GitHub tokens pasted into provider vars.
  for (const harnessId of HARNESS_IDS) {
    const definition = registry.harnesses[harnessId];
    const presentByMode = new Map<CredentialMode, { readonly vars: string[]; readonly values: string[] }>();

    for (const mode of definition.supportedCredentialModes) {
      const slot = definition.credentials[mode];
      if (slot === undefined) continue;
      for (const varName of [slot.hostEnvVar, slot.containerEnvVar]) {
        const val = input.hostEnv[varName];
        if (!hasValue(val)) continue;
        const entry = presentByMode.get(mode) ?? { vars: [], values: [] };
        if (!entry.vars.includes(varName)) {
          entry.vars.push(varName);
          entry.values.push(val);
        }
        presentByMode.set(mode, entry);

        if (GITHUB_TOKEN_VALUE_PATTERN.test(val.trim())) {
          hasCredentialFailure = true;
          findings.push({
            id: `credentials.forbidden-token.${varName}`,
            category: "credentials",
            status: "fail",
            code: "DOCTOR_CREDENTIALS_FORBIDDEN_TOKEN",
            message: `${varName} contains a GitHub token value instead of a ${definition.label} credential.`,
            remediation: `Replace ${varName} with a valid ${definition.label} credential and keep GitHub tokens strictly in host-only GitHub variables.`,
          });
          continue;
        }

        const prefixProblem = validateProviderCredentialValue(harnessId, mode, val);
        if (prefixProblem !== undefined) {
          hasCredentialFailure = true;
          findings.push({
            id: `credentials.swapped.${harnessId}.${varName}`,
            category: "credentials",
            status: "fail",
            code: "DOCTOR_CREDENTIALS_SWAPPED",
            message: `Invalid ${harnessId} credential in ${varName}: ${prefixProblem}.`,
            remediation: `Store a valid credential in the matching ${harnessId} slot so billing mode and token type agree.`,
          });
        }
      }
    }

    if (presentByMode.size > 1) {
      hasCredentialFailure = true;
      const allVars = [...presentByMode.values()].flatMap((entry) => entry.vars);
      findings.push({
        id: `credentials.ambiguous.${harnessId}`,
        category: "credentials",
        status: "fail",
        code: "DOCTOR_CREDENTIALS_AMBIGUOUS",
        message: `Ambiguous credentials for "${harnessId}": both subscription and API key variables are set (${allVars.join(", ")}).`,
        remediation: `Unset one of the ${harnessId} credential variables so only a single billing mode is active.`,
      });
    }
  }

  // 3. Check configured role credential-mode alignment and cross-provider completeness (no silent billing fallback).
  if (config !== undefined) {
    const rolesToCheck = [
      config.roles.implement,
      config.roles.fix,
      config.roles.review,
      ...(config.roles["pr-writer"] !== undefined ? [config.roles["pr-writer"]] : []),
    ];
    const anyProviderCredPresent = allProviderCredentialNames(registry).some((name) => hasValue(input.hostEnv[name]));
    const seenPairs = new Set<string>();
    for (const assignment of rolesToCheck) {
      const pairKey = `${assignment.harness}:${assignment.credentialMode}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      const def = registry.harnesses[assignment.harness];
      const requestedSlot = def.credentials[assignment.credentialMode];
      if (requestedSlot === undefined) continue;
      const hasRequested = hasValue(input.hostEnv[requestedSlot.hostEnvVar]) || hasValue(input.hostEnv[requestedSlot.containerEnvVar]);
      if (hasRequested) continue;

      const otherMode = def.supportedCredentialModes.find((mode) => {
        if (mode === assignment.credentialMode) return false;
        const slot = def.credentials[mode];
        return slot !== undefined && (hasValue(input.hostEnv[slot.hostEnvVar]) || hasValue(input.hostEnv[slot.containerEnvVar]));
      });
      if (otherMode !== undefined) {
        hasCredentialFailure = true;
        findings.push({
          id: `credentials.mode-mismatch.${assignment.role}`,
          category: "credentials",
          status: "fail",
          code: "DOCTOR_CREDENTIALS_MODE_MISMATCH",
          message: `Role "${assignment.role}" (${assignment.harness}) requests "${assignment.credentialMode}" (${requestedSlot.hostEnvVar}), but only "${otherMode}" is present in the environment.`,
          remediation: `Supply ${requestedSlot.hostEnvVar} or update roles.${assignment.role}.credentialMode to "${otherMode}". Silent billing fallback is refused.`,
        });
      } else if (anyProviderCredPresent) {
        hasCredentialFailure = true;
        findings.push({
          id: `credentials.missing.${assignment.role}`,
          category: "credentials",
          status: "fail",
          code: "DOCTOR_CREDENTIALS_MISSING",
          message: `Role "${assignment.role}" (${assignment.harness}) requires "${assignment.credentialMode}" credential (${requestedSlot.hostEnvVar}), which is missing from the environment.`,
          remediation: `Supply ${requestedSlot.hostEnvVar} (or align roles.${assignment.role} with an available provider).`,
        });
      }
    }
  }

  // 4. Forbidden tokens & CI job credential coexistence checks.
  if (input.profile === "ci") {
    for (const ghVar of ["GITHUB_TOKEN", "GH_TOKEN"] as const) {
      const val = input.hostEnv[ghVar];
      if (hasValue(val) && CLASSIC_PAT_PATTERN.test(val.trim())) {
        hasCredentialFailure = true;
        findings.push({
          id: `credentials.classic-pat.${ghVar}`,
          category: "credentials",
          status: "fail",
          code: "DOCTOR_CREDENTIALS_FORBIDDEN_TOKEN",
          message: `${ghVar} contains a classic personal access token (ghp_*), which carries overly broad user permissions in CI.`,
          remediation: "Use a short-lived, narrowly scoped GitHub App installation token or GITHUB_TOKEN instead of a classic PAT.",
        });
      }
    }

    const activeProviderVars = allProviderCredentialNames(registry).filter((name) => hasValue(input.hostEnv[name]));
    const activeAppKeys = (GITHUB_APP_KEYS as readonly string[]).filter((name) => hasValue(input.hostEnv[name]));
    if (activeProviderVars.length > 0 && activeAppKeys.length > 0) {
      hasCredentialFailure = true;
      findings.push({
        id: "credentials.ci-coexistence",
        category: "credentials",
        status: "fail",
        code: "DOCTOR_CREDENTIALS_FORBIDDEN_COEXISTENCE",
        message: `CI environment exposes both GitHub App credentials (${activeAppKeys.join(", ")}) and model provider credentials (${activeProviderVars.join(", ")}) in the same job.`,
        remediation: "Isolate GitHub App credentials (Plan/Publish/Report jobs) from model provider credentials (Engineer job) across separate jobs.",
      });
    }
  }

  if (!hasCredentialFailure) {
    findings.push({
      id: "credentials.ok",
      category: "credentials",
      status: "pass",
      code: "DOCTOR_CREDENTIALS_OK",
      message: "Credential hygiene passed: no ambiguous dual credentials, swapped tokens, or forbidden `.sandcastle/.env` keys detected.",
    });
  }
};

const RATE_LIMIT_MESSAGE_PATTERN = /\brate limit\b|\bsecondary rate limit\b|\babuse detection\b/i;

const autoMergeFindingFor = (repo: string, allowAutoMerge: AutoMergeSetting | undefined): DoctorFinding | undefined => {
  if (allowAutoMerge === true) {
    return {
      id: "branch-protection.auto-merge",
      category: "branch-protection",
      status: "fail",
      code: "DOCTOR_AUTO_MERGE_ENABLED",
      message: `Repository "${repo}" has "Allow auto-merge" enabled, which weakens strictly human-initiated merges.`,
      remediation: 'Disable "Allow auto-merge" in GitHub repository settings.',
    };
  }
  if (allowAutoMerge === "unknown") {
    return {
      id: "branch-protection.auto-merge-unverifiable",
      category: "branch-protection",
      status: "warn",
      code: "DOCTOR_AUTO_MERGE_UNVERIFIABLE",
      message: `Repository "${repo}" metadata omitted \`allow_auto_merge\`, so auto-merge status could not be verified with the current token's permissions.`,
      remediation: 'Verify "Allow auto-merge" is disabled in GitHub repository settings (or audit with a token that exposes repository settings).',
    };
  }
  return undefined;
};

/** Evaluates a GitHub default branch protection snapshot for strictly human-only merges. */
export const evaluateBranchProtection = (
  snapshot: BranchProtectionSnapshot,
  options: EvaluateBranchProtectionOptions = {},
): readonly DoctorFinding[] => {
  const allowUnprotected = options.allowUnprotectedDefaultBranch === true;
  const ciHint =
    options.includeCiWorkflowHint === true
      ? " CI runs also require setting `allow-unprotected-default-branch: true` on the `.github/workflows/delivery.yml` call (or `--allow-unprotected-default-branch` for CI live preflight)."
      : "";
  const optOutRiskSuffix =
    ` Downgraded to warning because \`allowUnprotectedDefaultBranch: true\` is configured — human-only merges, force-push blocks, and deletion blocks on the default branch are not enforced by GitHub.${ciHint}`;

  if (snapshot.kind === "skipped-offline") {
    return [
      {
        id: "branch-protection.skipped-offline",
        category: "branch-protection",
        status: "warn",
        code: "DOCTOR_BRANCH_PROTECTION_SKIPPED_OFFLINE",
        message: "Skipped remote GitHub default-branch protection audit because `--offline` mode is active.",
        remediation: "Re-run `sandcastle-runner doctor` with GitHub access before enabling live automated writes.",
      },
    ];
  }

  if (snapshot.kind === "skipped-local") {
    return [
      {
        id: "branch-protection.skipped-local",
        category: "branch-protection",
        status: "warn",
        code: "DOCTOR_BRANCH_PROTECTION_SKIPPED_LOCAL",
        message: `Skipped remote GitHub branch protection check in local profile: ${snapshot.reason}`,
        remediation: "Pass `--repo owner/name` with a read-only `GITHUB_TOKEN` (or run with `--profile ci`) to audit remote branch protection.",
      },
    ];
  }

  if (snapshot.kind === "missing-token") {
    return [
      {
        id: "branch-protection.no-token",
        category: "branch-protection",
        status: "fail",
        code: "DOCTOR_BRANCH_PROTECTION_NO_TOKEN",
        message: `Cannot verify default-branch protection: ${snapshot.reason}`,
        remediation: "Provide a read-only `GITHUB_TOKEN` / `GH_TOKEN` and `--repo owner/name` (or use `--offline` for local-only checks).",
      },
    ];
  }

  if (snapshot.kind === "unreadable") {
    const unreadableFindings: DoctorFinding[] = [];
    const autoMergeFinding = autoMergeFindingFor(snapshot.repo, snapshot.allowAutoMerge);
    if (autoMergeFinding !== undefined) {
      unreadableFindings.push(autoMergeFinding);
    }
    const isRateLimited = snapshot.rateLimited === true || RATE_LIMIT_MESSAGE_PATTERN.test(snapshot.message);
    const downgrade403 =
      allowUnprotected &&
      snapshot.status === 403 &&
      snapshot.scope !== "repo" &&
      !isRateLimited;
    unreadableFindings.push({
      id: "branch-protection.unreadable",
      category: "branch-protection",
      status: downgrade403 ? "warn" : "fail",
      code: "DOCTOR_BRANCH_PROTECTION_UNREADABLE",
      message: downgrade403
        ? `Failed to read default-branch protection for "${snapshot.repo}" (HTTP ${snapshot.status}): ${snapshot.message}.${optOutRiskSuffix}`
        : `Failed to read default-branch protection for "${snapshot.repo}" (HTTP ${snapshot.status}): ${snapshot.message}`,
      remediation: downgrade403
        ? "Enable default-branch protection (or grant the token administration:read access) and remove `allowUnprotectedDefaultBranch` when your repository supports it."
        : isRateLimited
          ? "Wait for the GitHub API rate limit to reset and retry."
          : "Grant the audit token read access to repository administration / branch protection settings and retry.",
    });
    return unreadableFindings;
  }

  const findings: DoctorFinding[] = [];
  const target = `${snapshot.repo}@${snapshot.defaultBranch}`;
  const protectionFindingStatus: DoctorStatus = allowUnprotected ? "warn" : "fail";
  const pushProtectionFinding = (finding: Omit<DoctorFinding, "status">): void => {
    findings.push({
      ...finding,
      status: protectionFindingStatus,
      message: allowUnprotected ? `${finding.message}${optOutRiskSuffix}` : finding.message,
    });
  };

  const autoMergeFinding = autoMergeFindingFor(snapshot.repo, snapshot.allowAutoMerge);
  if (autoMergeFinding !== undefined) {
    findings.push(autoMergeFinding);
  }

  const hasClassic = snapshot.classic !== null;
  const hasRulesets = snapshot.rulesets.length > 0;

  if (!hasClassic && !hasRulesets) {
    pushProtectionFinding({
      id: "branch-protection.missing",
      category: "branch-protection",
      code: "DOCTOR_BRANCH_PROTECTION_MISSING",
      message: `Default branch "${target}" has neither classic branch protection nor active repository rulesets.`,
      remediation: `Protect "${snapshot.defaultBranch}" with required pull request reviews (>= 1 human approval), administrator enforcement, and blocked force-pushes/deletions.`,
    });
    return findings;
  }

  const maxClassicApprovals = snapshot.classic?.requiredApprovingReviewCount ?? 0;
  const maxRulesetApprovals = snapshot.rulesets.reduce((max, r) => Math.max(max, r.requiredApprovingReviewCount), 0);
  if (Math.max(maxClassicApprovals, maxRulesetApprovals) < 1) {
    pushProtectionFinding({
      id: "branch-protection.no-human-review",
      category: "branch-protection",
      code: "DOCTOR_BRANCH_PROTECTION_NO_HUMAN_REVIEW",
      message: `Default branch "${target}" does not require at least 1 approving pull request review.`,
      remediation: `Enable "Require a pull request before merging" with at least 1 required approving review on "${snapshot.defaultBranch}".`,
    });
  }

  if (snapshot.classic !== null) {
    if (!snapshot.classic.enforceAdmins) {
      pushProtectionFinding({
        id: "branch-protection.admin-bypass",
        category: "branch-protection",
        code: "DOCTOR_BRANCH_PROTECTION_ADMIN_BYPASS",
        message: `Default branch "${target}" does not enforce protection rules for administrators (\`enforce_admins\` is disabled).`,
        remediation: `Enable "Do not allow bypassing the above settings" (enforce_admins) on "${snapshot.defaultBranch}".`,
      });
    }
    if (snapshot.classic.hasBypassAllowances) {
      pushProtectionFinding({
        id: "branch-protection.bypass-allowed",
        category: "branch-protection",
        code: "DOCTOR_BRANCH_PROTECTION_BYPASS_ALLOWED",
        message: `Default branch "${target}" allows specific users, teams, or apps to bypass pull request review requirements.`,
        remediation: `Clear all pull request bypass allowances on "${snapshot.defaultBranch}" so no automation or app can bypass human approval.`,
      });
    }
    if (snapshot.classic.allowForcePushes) {
      pushProtectionFinding({
        id: "branch-protection.force-push",
        category: "branch-protection",
        code: "DOCTOR_BRANCH_PROTECTION_FORCE_PUSH_ALLOWED",
        message: `Default branch "${target}" permits force pushes.`,
        remediation: `Disable force pushes on "${snapshot.defaultBranch}".`,
      });
    }
    if (snapshot.classic.allowDeletions) {
      pushProtectionFinding({
        id: "branch-protection.deletion",
        category: "branch-protection",
        code: "DOCTOR_BRANCH_PROTECTION_DELETION_ALLOWED",
        message: `Default branch "${target}" permits branch deletion.`,
        remediation: `Disable branch deletions on "${snapshot.defaultBranch}".`,
      });
    }
    if (!snapshot.classic.dismissStaleReviews) {
      findings.push({
        id: "branch-protection.stale-reviews",
        category: "branch-protection",
        status: "warn",
        code: "DOCTOR_BRANCH_PROTECTION_STALE_REVIEWS",
        message: `Default branch "${target}" does not dismiss stale pull request approvals when new commits are pushed.`,
        remediation: `Enable "Dismiss stale pull request approvals when new commits are pushed" on "${snapshot.defaultBranch}".`,
      });
    }
  } else {
    // Rulesets-only protection
    const blocksForcePush = snapshot.rulesets.some((r) => r.blocksForcePush);
    const blocksDeletion = snapshot.rulesets.some((r) => r.blocksDeletion);
    const hasBypassActors = snapshot.rulesets.some((r) => r.hasBypassActors);
    if (!blocksForcePush) {
      pushProtectionFinding({
        id: "branch-protection.ruleset-force-push",
        category: "branch-protection",
        code: "DOCTOR_BRANCH_PROTECTION_FORCE_PUSH_ALLOWED",
        message: `Active rulesets on "${target}" do not block force pushes (non_fast_forward).`,
        remediation: `Add a "Block force pushes" rule to the default-branch ruleset for "${snapshot.defaultBranch}".`,
      });
    }
    if (!blocksDeletion) {
      pushProtectionFinding({
        id: "branch-protection.ruleset-deletion",
        category: "branch-protection",
        code: "DOCTOR_BRANCH_PROTECTION_DELETION_ALLOWED",
        message: `Active rulesets on "${target}" do not block branch deletion.`,
        remediation: `Add a "Restrict deletions" rule to the default-branch ruleset for "${snapshot.defaultBranch}".`,
      });
    }
    if (hasBypassActors) {
      pushProtectionFinding({
        id: "branch-protection.ruleset-bypass",
        category: "branch-protection",
        code: "DOCTOR_BRANCH_PROTECTION_BYPASS_ALLOWED",
        message: `Active rulesets on "${target}" include bypass actors that can skip pull request review.`,
        remediation: `Remove bypass actors from the default-branch ruleset on "${snapshot.defaultBranch}".`,
      });
    }
  }

  const hasBlockingOrDowngradedFinding = findings.some(
    (finding) =>
      finding.status === "fail" ||
      (finding.status === "warn" &&
        finding.code !== "DOCTOR_BRANCH_PROTECTION_STALE_REVIEWS" &&
        finding.code !== "DOCTOR_AUTO_MERGE_UNVERIFIABLE"),
  );
  if (!hasBlockingOrDowngradedFinding) {
    findings.push({
      id: "branch-protection.ok",
      category: "branch-protection",
      status: "pass",
      code: "DOCTOR_BRANCH_PROTECTION_OK",
      message:
        snapshot.allowAutoMerge === "unknown"
          ? `Default branch "${target}" enforces human-only PR merges with bypass, force-push, and deletion blocked (allow_auto_merge was omitted by GitHub and could not be verified with this token).`
          : `Default branch "${target}" enforces human-only PR merges with auto-merge, bypass, force-push, and deletion blocked.`,
    });
  }

  return findings;
};

/**
 * Returns true only when `snapshot` fails under strict branch-protection rules
 * AND enabling `allowUnprotectedDefaultBranch` would eliminate every failure
 * (false for `allow_auto_merge: true`, rate limits, 5xx/401, or repo-read failures).
 */
export const isOptOutEligibleBranchProtectionFailure = (snapshot: BranchProtectionSnapshot): boolean => {
  const strictFails = evaluateBranchProtection(snapshot, { allowUnprotectedDefaultBranch: false }).filter(
    (finding) => finding.status === "fail",
  );
  if (strictFails.length === 0) return false;
  const optedInFails = evaluateBranchProtection(snapshot, { allowUnprotectedDefaultBranch: true }).filter(
    (finding) => finding.status === "fail",
  );
  return optedInFails.length === 0;
};

const isUnpinnedImageRef = (image: string): boolean => {
  const trimmed = image.trim();
  if (/@sha256:[0-9a-f]{64}$/i.test(trimmed)) return false;
  const lastSlash = trimmed.lastIndexOf("/");
  const tagColon = trimmed.indexOf(":", lastSlash + 1);
  if (tagColon < 0) return true;
  const tag = trimmed.slice(tagColon + 1).toLowerCase();
  return tag === "" || tag === "latest";
};

const auditContainer = (
  input: DoctorAuditInput,
  config: ResolvedRunnerConfig | undefined,
  findings: DoctorFinding[],
): void => {
  let hasContainerFailure = false;
  const runtime = config?.container.runtime ?? "docker";

  if (input.runtimeAvailable === false) {
    hasContainerFailure = true;
    findings.push({
      id: "container.runtime-unavailable",
      category: "container",
      status: "fail",
      code: "DOCTOR_CONTAINER_RUNTIME_UNAVAILABLE",
      message: `Configured container runtime "${runtime}" is not available or its daemon is not running.`,
      remediation: `Install and start "${runtime}", or update \`container.runtime\` in \`sandcastle-runner.config.json\`.`,
    });
  }

  if (config !== undefined) {
    const memoryBytes = parseMemoryBytes(config.container.resources.memory);
    if ((memoryBytes !== undefined && memoryBytes < ONE_GIB) || config.container.resources.pidsLimit < 256) {
      findings.push({
        id: "container.low-resources",
        category: "container",
        status: "warn",
        code: "DOCTOR_CONTAINER_LOW_RESOURCES",
        message: `Container resource limits (memory=${config.container.resources.memory}, pidsLimit=${config.container.resources.pidsLimit}) are below recommended engineering minimums (1g RAM, 256 PIDs).`,
        remediation: 'Raise `container.resources` (default is memory "4g", cpus 2, pidsLimit 512) to avoid OOM failures during builds and tests.',
      });
    }

    if (config.container.egress.profile === "unrestricted") {
      findings.push({
        id: "container.egress-unrestricted",
        category: "container",
        status: "warn",
        code: "DOCTOR_CONTAINER_EGRESS_UNRESTRICTED",
        message: 'Container egress profile is set to "unrestricted", allowing credentialed model containers outbound access to arbitrary hosts.',
        remediation: 'Set `container.egress.profile` to "provider-only" (or "custom" with an explicit host allowlist).',
      });
    }

    if (config.container.image !== undefined && isUnpinnedImageRef(config.container.image)) {
      findings.push({
        id: "container.image-unpinned",
        category: "container",
        status: "warn",
        code: "DOCTOR_CONTAINER_IMAGE_UNPINNED",
        message: `Configured container image "${config.container.image}" uses a floating tag or no digest pin.`,
        remediation: "Pin `container.image` to an immutable `@sha256:...` digest or exact version tag.",
      });
    } else if (config.container.image === undefined && input.dockerfile === undefined) {
      findings.push({
        id: "container.image-default",
        category: "container",
        status: "warn",
        code: "DOCTOR_CONTAINER_IMAGE_DEFAULT",
        message: "Neither `container.image` nor `.sandcastle/Dockerfile` is configured.",
        remediation: "Set a digest-pinned `container.image` or run `sandcastle-runner init --dockerfile` to scaffold a project Dockerfile.",
      });
    }
  }

  if (input.dockerfile !== undefined) {
    const { path, content } = input.dockerfile;
    if (containsEmbeddedSecretLiteral(content)) {
      hasContainerFailure = true;
      findings.push({
        id: "container.dockerfile-secret",
        category: "container",
        status: "fail",
        code: "DOCTOR_DOCKERFILE_EMBEDDED_SECRET",
        location: path,
        message: `Dockerfile "${path}" appears to contain an embedded secret or token literal.`,
        remediation: `Remove all secret values from "${path}". Credentials are injected at runtime by the credential guard.`,
      });
    }

    const instructions = parseDockerfileInstructions(content);
    const userInstructions = instructions.filter((inst) => inst.keyword === "USER");
    const lastUser = userInstructions[userInstructions.length - 1]?.args.trim().toLowerCase();
    if (lastUser === undefined || lastUser === "root" || lastUser === "0" || lastUser === "0:0" || lastUser.startsWith("root:")) {
      hasContainerFailure = true;
      findings.push({
        id: "container.dockerfile-root-user",
        category: "container",
        status: "fail",
        code: "DOCTOR_DOCKERFILE_ROOT_USER",
        location: path,
        message: `Dockerfile "${path}" does not switch to a non-root USER (found: ${lastUser ?? "none"}).`,
        remediation: `Add a non-root \`USER\` instruction (for example, \`USER \${AGENT_UID}:\${AGENT_GID}\`) in "${path}".`,
      });
    }

    const usesHarnessBinaries = instructions.some(
      (inst) =>
        (inst.keyword === "COPY" && /--from=harness-binaries\b/i.test(inst.args)) ||
        (inst.keyword === "FROM" && /sandcastle-runner-/i.test(inst.args)),
    );
    const hasCustomPrebuiltImage =
      config?.container.image !== undefined && config.container.image.trim() !== "";
    if (!usesHarnessBinaries && !hasCustomPrebuiltImage) {
      findings.push({
        id: "container.dockerfile-no-harness-binaries",
        category: "container",
        status: "warn",
        code: "DOCTOR_DOCKERFILE_NO_HARNESS_BINARIES",
        location: path,
        message: `Dockerfile "${path}" does not copy from \`harness-binaries\` or base on a \`sandcastle-runner-*\` convenience image.`,
        remediation: `Copy checksum-verified harness CLIs via \`COPY --from=harness-binaries /usr/local/ /usr/local/\` in "${path}".`,
      });
    }
  }

  if (!hasContainerFailure) {
    const runtimeNote = input.runtimeAvailable === true ? `${runtime} available` : `${runtime} configured`;
    findings.push({
      id: "container.ok",
      category: "container",
      status: "pass",
      code: "DOCTOR_CONTAINER_OK",
      message: `Container configuration sanity passed (${runtimeNote}).`,
    });
  }
};

/** Runs all six repository safety audits purely on collected inputs. */
export const runDoctorAudit = (input: DoctorAuditInput): DoctorReport => {
  const findings: DoctorFinding[] = [];
  const config = auditConfig(input, findings);
  auditChecks(config, findings);
  auditCredentials(input, config, findings);

  const defaultBranch =
    input.branchProtection.kind === "checked"
      ? input.branchProtection.defaultBranch
      : input.branchProtection.kind === "unreadable" && input.branchProtection.defaultBranch !== undefined
        ? input.branchProtection.defaultBranch
        : "main";
  findings.push(
    ...auditWorkflows(input.workflows, {
      defaultBranch,
      ...(input.branchPrefix !== undefined ? { branchPrefix: input.branchPrefix } : {}),
    }),
  );
  findings.push(
    ...evaluateBranchProtection(input.branchProtection, {
      allowUnprotectedDefaultBranch: config?.allowUnprotectedDefaultBranch === true,
      includeCiWorkflowHint: true,
    }),
  );
  auditContainer(input, config, findings);

  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const finding of findings) {
    if (finding.status === "pass") pass += 1;
    else if (finding.status === "warn") warn += 1;
    else fail += 1;
  }

  return {
    schemaVersion: 1,
    ok: fail === 0,
    profile: input.profile,
    summary: { pass, warn, fail, total: findings.length },
    findings,
  };
};

/** Renders a human-readable, secret-redacted doctor audit report. */
export const formatDoctorReport = (
  report: DoctorReport,
  extraSecrets: readonly string[] = [],
  hostEnv?: Readonly<Record<string, string | undefined>>,
): string => {
  const secrets = [...extraSecrets, ...(hostEnv !== undefined ? secretValuesFrom(hostEnv) : [])];
  const header = report.ok
    ? `Sandcastle doctor (${report.profile}): PASS (${report.summary.pass} passed, ${report.summary.warn} warnings, ${report.summary.fail} failed)`
    : `Sandcastle doctor (${report.profile}): FAIL (${report.summary.pass} passed, ${report.summary.warn} warnings, ${report.summary.fail} failed)`;

  const lines: string[] = [header, ""];
  for (const finding of report.findings) {
    const badge = finding.status.toUpperCase().padEnd(4, " ");
    const loc = finding.location !== undefined ? ` (${finding.location})` : "";
    lines.push(`[${badge}] [${finding.code}] ${finding.message}${loc}`);
    if (finding.remediation !== undefined && finding.status !== "pass") {
      lines.push(`       Fix: ${finding.remediation}`);
    }
  }

  const raw = `${lines.join("\n")}\n`;
  return sanitise(raw, secrets, raw.length + 100);
};

/** Formats a deterministic JSON representation of a doctor report. */
export const formatDoctorJson = (
  report: DoctorReport,
  extraSecrets: readonly string[] = [],
  hostEnv?: Readonly<Record<string, string | undefined>>,
): string => {
  const secrets = [...extraSecrets, ...(hostEnv !== undefined ? secretValuesFrom(hostEnv) : [])];
  const raw = `${JSON.stringify(report, null, 2)}\n`;
  return sanitise(raw, secrets, raw.length + 100);
};
