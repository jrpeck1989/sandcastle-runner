/**
 * Pure startup guards and helpers for live preflight checks.
 * Supports both CI (manual dispatch or weekly schedule on the protected
 * default branch) and local
 * developer profiles with zero hardcoded repository slugs, default branch
 * names, or issue numbers.
 */
import type { ResolvedRunnerConfig } from "./config-schema.ts";
import {
  allProviderCredentialNames,
  credentialPlan,
  hostVarsFor,
} from "./credential-guard.ts";
import { checkSandboxEnvFile, GITHUB_APP_KEYS, HOST_ONLY_KEYS } from "./env-guard.ts";
import {
  getDefaultRegistry,
  type HarnessId,
  type HarnessRegistry,
  type ResolvedRoleAssignment,
} from "./harness-registry.ts";

export const LIVE_CHECKS = ["live", "missing-access", "unavailable-model"] as const;
export type LiveCheck = (typeof LIVE_CHECKS)[number];

export const EXECUTION_PROFILES = ["ci", "local"] as const;
export type ExecutionProfile = (typeof EXECUTION_PROFILES)[number];

export const DEFAULT_LIVE_CONFIRMATION = "run live preflight";
export const UNAVAILABLE_PROBE_MODEL_ID = "sandcastle-preflight-no-such-model";

/** GitHub Actions events allowed to start a CI live preflight. */
export const LIVE_PREFLIGHT_EVENTS = ["workflow_dispatch", "schedule"] as const;

export const parseLiveCheck = (input: string | undefined): LiveCheck => {
  const value = (input ?? "live").trim();
  if ((LIVE_CHECKS as readonly string[]).includes(value)) return value as LiveCheck;
  throw new Error(`Unknown live check "${value}". Use one of: ${LIVE_CHECKS.join(", ")}.`);
};

export interface LiveStartInput {
  readonly profile: ExecutionProfile;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly check: LiveCheck;
  readonly requireVerifiedModels: boolean;
  readonly activeHarnesses: readonly HarnessId[];
  readonly registry?: HarnessRegistry;
  readonly expectedRepository?: string;
  readonly defaultBranch?: string;
  /**
   * True only when BOTH `config.allowUnprotectedDefaultBranch` AND the CI
   * workflow/CLI opt-in flag (`allow-unprotected-default-branch`) are enabled.
   * Skips `GITHUB_REF_PROTECTED === "true"` while keeping `GITHUB_REF === refs/heads/<defaultBranch>` enforced.
   */
  readonly allowUnprotectedDefaultBranch?: boolean;
  readonly expectedConfirmation?: string;
  readonly confirmationInput?: string;
  readonly sandboxEnvFile?: string | undefined;
}

const isNonEmpty = (value: string | undefined): value is string => value !== undefined && value.trim() !== "";

/**
 * Collects every reason a live preflight must refuse to start before any
 * container or provider call is made.
 */
export const liveStartProblems = (input: LiveStartInput): string[] => {
  const registry = input.registry ?? getDefaultRegistry();
  const problems: string[] = [];
  const confirmation = input.expectedConfirmation ?? DEFAULT_LIVE_CONFIRMATION;
  const providedConfirm = (input.confirmationInput ?? input.env.SANDCASTLE_LIVE_CONFIRM ?? "").trim();

  const eventName = input.env.GITHUB_EVENT_NAME ?? "";
  // A scheduled run only ever starts from a cron line committed to the default
  // branch, so it is the one case that needs no typed confirmation.
  const isScheduledCiRun = input.profile === "ci" && input.env.GITHUB_ACTIONS === "true" && eventName === "schedule";

  if (input.profile === "ci") {
    if ((input.env.SANDCASTLE_PROVIDER_MODE ?? "").trim() !== "live") {
      problems.push('SANDCASTLE_PROVIDER_MODE must be "live" for CI live preflight.');
    }
    const isAllowedEvent =
      input.env.GITHUB_ACTIONS === "true" &&
      (LIVE_PREFLIGHT_EVENTS as readonly string[]).includes(eventName);
    if (!isAllowedEvent) {
      problems.push(
        "CI live preflight requires a manual workflow_dispatch or scheduled run in GitHub Actions.",
      );
    }
    if (input.allowUnprotectedDefaultBranch !== true && input.env.GITHUB_REF_PROTECTED !== "true") {
      problems.push(
        "CI live preflight requires a protected branch (GITHUB_REF_PROTECTED=true).",
      );
    }
    if (input.expectedRepository !== undefined && input.env.GITHUB_REPOSITORY !== input.expectedRepository) {
      problems.push(
        `GITHUB_REPOSITORY "${input.env.GITHUB_REPOSITORY ?? ""}" does not match expected repository "${input.expectedRepository}".`,
      );
    }
    const expectedDefaultBranch =
      input.defaultBranch !== undefined && input.defaultBranch.trim() !== ""
        ? input.defaultBranch.trim()
        : "main";
    const expectedRef = `refs/heads/${expectedDefaultBranch}`;
    if (input.env.GITHUB_REF !== expectedRef) {
      problems.push(
        `GITHUB_REF "${input.env.GITHUB_REF ?? ""}" must match ${input.allowUnprotectedDefaultBranch === true ? "default" : "protected default"} branch "${expectedRef}".`,
      );
    }
    if (input.env.RUNNER_DEBUG === "1") {
      problems.push("Debug logging (RUNNER_DEBUG=1) must be off before running with live credentials.");
    }
  }

  if (!isScheduledCiRun && providedConfirm !== confirmation) {
    problems.push(`Confirmation mismatch: provide "${confirmation}" before making live provider calls.`);
  }

  // Refuse any GitHub / host-only credential even when blank-valued.
  for (const name of [...HOST_ONLY_KEYS, ...GITHUB_APP_KEYS]) {
    if (name in input.env) {
      problems.push(`${name} is set. Live preflight must hold zero GitHub or host-only credentials.`);
    }
  }
  for (const name of Object.keys(input.env)) {
    if (/^(GH|GITHUB)_/i.test(name) && !(HOST_ONLY_KEYS as readonly string[]).includes(name) && !(GITHUB_APP_KEYS as readonly string[]).includes(name)) {
      if (name === "GITHUB_ACTIONS" || name === "GITHUB_EVENT_NAME" || name === "GITHUB_REPOSITORY" || name === "GITHUB_REF" || name === "GITHUB_REF_PROTECTED" || name === "GITHUB_SHA" || name === "GITHUB_RUN_ID" || name === "GITHUB_STEP_SUMMARY" || name === "GITHUB_ACTOR" || name === "GITHUB_WORKFLOW" || name === "GITHUB_JOB" || name === "GITHUB_WORKSPACE" || name === "GITHUB_ENV" || name === "GITHUB_PATH" || name === "GITHUB_OUTPUT" || name === "GITHUB_API_URL" || name === "GITHUB_SERVER_URL" || name === "GITHUB_GRAPHQL_URL" || name === "GITHUB_EVENT_PATH" || name === "GITHUB_REF_NAME" || name === "GITHUB_REF_TYPE" || name === "GITHUB_RUN_ATTEMPT" || name === "GITHUB_RUN_NUMBER" || name === "GITHUB_RETENTION_DAYS" || name === "GITHUB_REPOSITORY_ID" || name === "GITHUB_REPOSITORY_OWNER" || name === "GITHUB_REPOSITORY_OWNER_ID" || name === "GITHUB_TRIGGERING_ACTOR" || name === "GITHUB_WORKFLOW_REF" || name === "GITHUB_WORKFLOW_SHA") {
        continue;
      }
      if (/TOKEN|SECRET|KEY|PAT|AUTH|CREDENTIAL/i.test(name)) {
        problems.push(`${name} is set. Live preflight must hold zero GitHub credentials.`);
      }
    }
  }

  // Only host env vars belonging to active harnesses may be present.
  const allowedProviderVars = new Set<string>(
    input.activeHarnesses.flatMap((harness) => hostVarsFor(harness, registry)),
  );
  for (const name of allProviderCredentialNames(registry)) {
    if (name in input.env && !allowedProviderVars.has(name)) {
      problems.push(
        `${name} is set, but live preflight may only hold credentials for active harnesses (${[...allowedProviderVars].join(", ")}).`,
      );
    }
  }

  problems.push(...checkSandboxEnvFile(input.sandboxEnvFile, registry));

  // Per-harness credential sanity checks before starting any container.
  for (const harness of new Set(input.activeHarnesses)) {
    const vars = hostVarsFor(harness, registry);
    const held = vars.filter((name) => isNonEmpty(input.env[name]));
    if (input.check === "missing-access") {
      if (held.length > 0) {
        problems.push(`The missing-access check must run without ${harness} credentials, but ${held.join(", ")} is set.`);
      }
    } else {
      const plan = credentialPlan(harness, input.env, { registry });
      if (!plan.ok && plan.code !== "missing-access") {
        problems.push(`${harness}: ${plan.reason}.`);
      }
    }
  }

  if (input.requireVerifiedModels && input.check === "unavailable-model") {
    problems.push("The unavailable-model check replaces model IDs with a synthetic ID, so requireVerifiedModels cannot be true.");
  }

  return problems;
};

/** Extracts only the active harnesses' host credentials from `env`. */
export const liveHostEnvForHarnesses = (
  env: Readonly<Record<string, string | undefined>>,
  harnesses: readonly HarnessId[],
  registry: HarnessRegistry = getDefaultRegistry(),
): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const harness of new Set(harnesses)) {
    for (const name of hostVarsFor(harness, registry)) {
      const value = env[name];
      if (isNonEmpty(value)) result[name] = value;
    }
  }
  return result;
};

/** Returns a config copy replacing every active role's modelId with `UNAVAILABLE_PROBE_MODEL_ID` (`verified: false`). */
export const withUnavailableModels = (config: ResolvedRunnerConfig): ResolvedRunnerConfig => {
  const replace = (assignment: ResolvedRoleAssignment): ResolvedRoleAssignment => ({
    ...assignment,
    modelId: UNAVAILABLE_PROBE_MODEL_ID,
    underlyingModel: UNAVAILABLE_PROBE_MODEL_ID,
    verified: false,
  });
  return {
    ...config,
    roles: {
      implement: replace(config.roles.implement),
      review: replace(config.roles.review),
      fix: replace(config.roles.fix),
      ...(config.roles["pr-writer"] !== undefined ? { "pr-writer": replace(config.roles["pr-writer"]) } : {}),
    },
  };
};
