/**
 * Pure core planning, provider-separation topology, security-boundary guards,
 * and artifact contract schemas for the bundled GitHub Action stages and
 * 5-job reusable delivery workflow (`Plan & Claim`, `Engineer`, `Publish`,
 * `Report`, `Settle Ticket`).
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import type { RunMode } from "./claim-gate.ts";
import { STACK_MODES, type ResolvedRunnerConfig, type StackMode } from "./config-schema.ts";
import { allProviderCredentialNames, hostVarsFor } from "./credential-guard.ts";
import { checkSandboxEnvFile, GITHUB_APP_KEYS, HOST_ONLY_KEYS } from "./env-guard.ts";
import {
  getDefaultRegistry,
  isHarnessId,
  type HarnessId,
  type HarnessRegistry,
  type Role,
} from "./harness-registry.ts";
import type { TicketState } from "./dependency-graph.ts";
import type { ParentSpec, TicketComment } from "./issue-tracker.ts";
import { isRecord } from "./primitives.ts";
import { sanitise } from "./redaction.ts";
import { parsePlannedStackWork, type PlannedStackWork } from "./stack-drain.ts";

export const ACTION_STAGES = [
  "plan-claim",
  "engineer",
  "publish",
  "report",
  "settle",
  "preflight",
  "simulate",
  "stack",
  "record-delivery",
  "drain",
  "continue-drain",
] as const;
export type ActionStageName = (typeof ACTION_STAGES)[number];

export const ENGINEER_ROLE_SCOPES = ["all", "implement", "review", "fix", "pr-writer"] as const;
export type EngineerRoleScope = (typeof ENGINEER_ROLE_SCOPES)[number];

/** What the scripted reviewer does in a simulated delivery. */
export const SIMULATED_REVIEWS = ["approve", "reject"] as const;
export type SimulatedReview = (typeof SIMULATED_REVIEWS)[number];

export const DELIVERY_PLAN_SCHEMA_VERSION = 1 as const;

export type ProviderTopologyMode = "single-provider" | "provider-separated";

export interface RoleProviders {
  readonly implement: HarnessId;
  readonly review: HarnessId;
  readonly fix: HarnessId;
  readonly prWriter: HarnessId | null;
}

export interface ProviderTopology {
  readonly mode: ProviderTopologyMode;
  readonly requiresProviderSplit: boolean;
  readonly singleProvider: HarnessId | null;
  readonly activeHarnesses: readonly HarnessId[];
  readonly roleProviders: RoleProviders;
}

export interface DeliveryPlanRecord {
  readonly schemaVersion: typeof DELIVERY_PLAN_SCHEMA_VERSION;
  readonly mode: RunMode;
  readonly repositoryId: string;
  readonly defaultBranch: string;
  readonly runId: string;
  readonly shouldRun: boolean;
  readonly skipReason?: string;
  readonly ticketId?: string;
  readonly displayId?: string;
  readonly branch?: string;
  readonly baseBranch?: string;
  readonly baseSha?: string;
  readonly policyDigest?: string;
  readonly configPath?: string;
  readonly providerTopology: ProviderTopology;
  readonly stackMode: StackMode;
  readonly autoDrain: boolean;
  /** Simulated plans only. Absent means the scripted reviewer approves. */
  readonly simulatedReview?: SimulatedReview;
  /** What this run works on when it drains a stack queue. Absent on every other plan. */
  readonly stackWork?: PlannedStackWork;
}

export interface TicketContextTicket {
  readonly id: string;
  readonly displayId: string;
  readonly title: string;
  readonly body: string;
  readonly url?: string | null;
  readonly state: TicketState;
  readonly labels: readonly string[];
  readonly parentId: string | null;
}

/**
 * Ticket snapshot handed from Plan & Claim to the zero-GitHub-credential
 * Engineer job inside the `delivery-plan` artifact (`ticket-context.json`).
 */
export interface TicketContextRecord {
  readonly schemaVersion: typeof DELIVERY_PLAN_SCHEMA_VERSION;
  readonly ticket: TicketContextTicket;
  readonly comments: readonly TicketComment[];
  readonly parent: ParentSpec | null;
  readonly defaultBranch: {
    readonly name: string;
    readonly sha: string;
  };
}

export type TicketContextParseResult =
  | { readonly ok: true; readonly context: TicketContextRecord }
  | { readonly ok: false; readonly reason: string };

/** Returns the active delivery roles executed for a given Engineer role scope. */
export const rolesForEngineerScope = (
  scope: EngineerRoleScope,
  config: Pick<ResolvedRunnerConfig, "prCopyMode" | "roles">,
): readonly Role[] => {
  if (scope === "implement") return ["implement"];
  if (scope === "review") return ["review"];
  if (scope === "fix") return ["fix"];
  if (scope === "pr-writer") {
    return config.prCopyMode === "llm" && config.roles["pr-writer"] !== undefined ? ["pr-writer"] : [];
  }
  return [
    "implement",
    "review",
    "fix",
    ...(config.prCopyMode === "llm" && config.roles["pr-writer"] !== undefined ? (["pr-writer"] as const) : []),
  ];
};

/** Verifies every role executed by `scope` is configured to use `provider`. */
export const checkProviderMatchesScope = (
  provider: HarnessId,
  scope: EngineerRoleScope,
  config: Pick<ResolvedRunnerConfig, "prCopyMode" | "roles">,
): string[] => {
  const problems: string[] = [];
  for (const role of rolesForEngineerScope(scope, config)) {
    const assignment = config.roles[role];
    if (assignment === undefined) {
      problems.push(`Role "${role}" is required for scope "${scope}" but has no resolved model assignment.`);
    } else if (assignment.harness !== provider) {
      problems.push(
        `Role "${role}" uses harness "${assignment.harness}", which does not match this Engineer job's provider "${provider}".`,
      );
    }
  }
  return problems;
};

type HostEnv = Readonly<Record<string, string | undefined>>;

const SHA_40 = /^[0-9a-f]{40}$/;
const SHA_64 = /^[0-9a-f]{64}$/;
const REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const ALLOWED_LIVE_EVENTS = new Set(["workflow_dispatch", "schedule", "workflow_call"]);

const PUBLISH_APP_KEYS: readonly string[] = [
  "SANDCASTLE_APP_CLIENT_ID",
  "SANDCASTLE_APP_PRIVATE_KEY",
  "FACTORY_APP_CLIENT_ID",
  "FACTORY_APP_PRIVATE_KEY",
];

const REVIEW_APP_KEYS: readonly string[] = [
  "SANDCASTLE_REVIEW_APP_CLIENT_ID",
  "SANDCASTLE_REVIEW_APP_PRIVATE_KEY",
  "FACTORY_REVIEW_APP_CLIENT_ID",
  "FACTORY_REVIEW_APP_PRIVATE_KEY",
];

const SAFE_GITHUB_METADATA_VARS = new Set([
  "GITHUB_ACTIONS",
  "GITHUB_EVENT_NAME",
  "GITHUB_REPOSITORY",
  "GITHUB_REF",
  "GITHUB_REF_PROTECTED",
  "GITHUB_SHA",
  "GITHUB_RUN_ID",
  "GITHUB_STEP_SUMMARY",
  "GITHUB_ACTOR",
  "GITHUB_WORKFLOW",
  "GITHUB_JOB",
  "GITHUB_WORKSPACE",
  "GITHUB_ENV",
  "GITHUB_PATH",
  "GITHUB_OUTPUT",
  "GITHUB_API_URL",
  "GITHUB_SERVER_URL",
  "GITHUB_GRAPHQL_URL",
  "GITHUB_EVENT_PATH",
  "GITHUB_REF_NAME",
  "GITHUB_REF_TYPE",
  "GITHUB_RUN_ATTEMPT",
  "GITHUB_RUN_NUMBER",
  "GITHUB_RETENTION_DAYS",
  "GITHUB_REPOSITORY_ID",
  "GITHUB_REPOSITORY_OWNER",
  "GITHUB_REPOSITORY_OWNER_ID",
  "GITHUB_TRIGGERING_ACTOR",
  "GITHUB_WORKFLOW_REF",
  "GITHUB_WORKFLOW_SHA",
]);

/**
 * Returns the host secret variable names that belong to a single harness
 * provider (e.g. `claude-code` -> API key + subscription token).
 */
export const providerSecretSlotNames = (
  harness: HarnessId,
  registry: HarnessRegistry = getDefaultRegistry(),
): readonly string[] => hostVarsFor(harness, registry);

/**
 * Computes whether a delivery run can use the single-provider fast path (one
 * Engineer job holding one provider's credentials) or must split across
 * provider-separated Engineer jobs so no job or container ever holds two
 * providers' credentials at once.
 */
export const planProviderTopology = (
  config: Pick<ResolvedRunnerConfig, "roles" | "prCopyMode">,
): ProviderTopology => {
  const implement = config.roles.implement.harness;
  const review = config.roles.review.harness;
  const fix = config.roles.fix.harness;
  const prWriter =
    config.prCopyMode === "llm" && config.roles["pr-writer"] !== undefined
      ? config.roles["pr-writer"].harness
      : null;

  const ordered = [implement, review, fix, ...(prWriter === null ? [] : [prWriter])];
  const activeHarnesses: HarnessId[] = [];
  for (const harness of ordered) {
    if (!activeHarnesses.includes(harness)) activeHarnesses.push(harness);
  }

  const requiresProviderSplit = activeHarnesses.length > 1;
  return {
    mode: requiresProviderSplit ? "provider-separated" : "single-provider",
    requiresProviderSplit,
    singleProvider: requiresProviderSplit ? null : (activeHarnesses[0] ?? null),
    activeHarnesses,
    roleProviders: {
      implement,
      review,
      fix,
      prWriter,
    },
  };
};

/** Fix-and-re-review rounds spelled out as jobs in `.github/workflows/delivery.yml` for provider-separated runs. */
export const PROVIDER_SEPARATED_MAX_FIX_CYCLES = 3;

/**
 * The fix cycle count at which a run stops. Every scope but `all` is one job of the provider-separated workflow, which
 * has a fixed number of rounds. `alreadyRun` counts cycles that earlier runs made, which use none of this run's rounds.
 */
export const fixCyclesForScope = (roleScope: EngineerRoleScope, configured: number, alreadyRun = 0): number =>
  roleScope === "all" ? configured : Math.min(configured, alreadyRun + PROVIDER_SEPARATED_MAX_FIX_CYCLES);

/** The warning for a provider-separated delivery that runs fewer fix cycles than the config allows, else `undefined`. */
export const fixCycleLimitWarning = (
  topology: Pick<ProviderTopology, "mode">,
  maxFixCycles: number,
): string | undefined =>
  topology.mode === "provider-separated" && maxFixCycles > PROVIDER_SEPARATED_MAX_FIX_CYCLES
    ? `maxFixCycles is ${String(maxFixCycles)}, but a delivery whose roles use different providers runs at most ${String(PROVIDER_SEPARATED_MAX_FIX_CYCLES)} fix cycles.`
    : undefined;

export interface PlanClaimGuardInput {
  readonly mode: RunMode;
  readonly env: HostEnv;
  readonly defaultBranch?: string;
  /**
   * True only when BOTH `config.allowUnprotectedDefaultBranch` AND the workflow
   * input `allow-unprotected-default-branch` are explicitly enabled.
   */
  readonly allowUnprotectedDefaultBranch?: boolean;
  readonly registry?: HarnessRegistry;
}

/**
 * Dual-gate opt-out for CI runs (`Plan & Claim` and live CI `preflight`).
 * Requires BOTH `config.allowUnprotectedDefaultBranch === true` AND the explicit
 * workflow/CLI opt-in flag so neither a stray config edit on an unprotected
 * branch nor an accidental workflow dispatch alone disables Main Branch protection.
 */
export const allowsUnprotectedDefaultBranchInCi = (
  config: Pick<ResolvedRunnerConfig, "allowUnprotectedDefaultBranch">,
  workflowOrCliOptIn: boolean,
): boolean => config.allowUnprotectedDefaultBranch && workflowOrCliOptIn;

/**
 * Verifies caller, actor, event, protected default branch (unless dual opt-out
 * is active), and strict secret boundaries for Job 1 (`Plan & Claim`): zero
 * provider secrets and zero checks-only review App keys.
 */
export const validatePlanClaimContext = (input: PlanClaimGuardInput): string[] => {
  const registry = input.registry ?? getDefaultRegistry();
  const problems: string[] = [];

  for (const name of allProviderCredentialNames(registry)) {
    if (name in input.env) {
      problems.push(`${name} is set. Plan & Claim must hold zero model provider credentials.`);
    }
  }
  for (const name of REVIEW_APP_KEYS) {
    if (name in input.env) {
      problems.push(`${name} is set. Plan & Claim must never hold checks-only review App credentials.`);
    }
  }

  if (input.mode === "live" && input.env.GITHUB_ACTIONS === "true") {
    const eventName = (input.env.GITHUB_EVENT_NAME ?? "").trim();
    if (!ALLOWED_LIVE_EVENTS.has(eventName)) {
      problems.push(
        `Disallowed GitHub Actions event "${eventName || "(unset)"}" for live Plan & Claim. Only ${[...ALLOWED_LIVE_EVENTS].join(", ")} are permitted.`,
      );
    }
    const repo = (input.env.GITHUB_REPOSITORY ?? "").trim();
    if (!REPO_SLUG.test(repo)) {
      problems.push(`Invalid or missing GITHUB_REPOSITORY "${repo}".`);
    }
    const actor = (input.env.GITHUB_ACTOR ?? "").trim();
    if (actor === "") {
      problems.push("Missing GITHUB_ACTOR: unable to verify triggering actor for Plan & Claim.");
    }
    if (input.allowUnprotectedDefaultBranch !== true && input.env.GITHUB_REF_PROTECTED !== "true") {
      problems.push("Live Plan & Claim requires a protected branch (GITHUB_REF_PROTECTED=true).");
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
      problems.push("Debug logging (RUNNER_DEBUG=1) must be off during live Plan & Claim.");
    }
  }

  return problems;
};

export interface UnprotectedBranchWarningInput {
  readonly defaultBranch: string;
  readonly repositoryId?: string;
  readonly stageLabel?: string;
  readonly reasons: readonly string[];
  readonly secrets?: readonly string[];
}

export interface UnprotectedBranchWarning {
  readonly text: string;
  readonly annotation: string;
  readonly markdown: string;
}

/**
 * Renders a prominent warning annotation and GitHub Actions step summary block
 * when the dual unprotected-default-branch opt-out allows a live run to proceed
 * without verified Main Branch protection.
 */
export const formatUnprotectedBranchWarning = (input: UnprotectedBranchWarningInput): UnprotectedBranchWarning => {
  const secrets = input.secrets ?? [];
  const stageLabel = input.stageLabel ?? "Plan & Claim";
  const target =
    input.repositoryId !== undefined && input.repositoryId.trim() !== ""
      ? `${input.repositoryId}@${input.defaultBranch}`
      : input.defaultBranch;
  const cleanReasons = input.reasons
    .map((reason) => sanitise(reason, secrets, 500).replace(/\s+/g, " ").trim())
    .filter((reason) => reason !== "");
  const detail = cleanReasons.join(" ");
  const hasUnverifiableAutoMerge = cleanReasons.some((reason) => /allow_auto_merge/i.test(reason));
  const autoMergeGuidance = hasUnverifiableAutoMerge
    ? "verify allow_auto_merge is disabled in repository settings"
    : "keep allow_auto_merge disabled";
  const text =
    `Unprotected default branch opt-out is active in ${stageLabel} for "${target}" ` +
    `(allowUnprotectedDefaultBranch: true + allow-unprotected-default-branch: true). ` +
    `${detail} ` +
    `GitHub is not enforcing Main Branch protection on "${input.defaultBranch}"; ${autoMergeGuidance} and restore branch protection when available.`;

  const lines = [
    `> [!WARNING]`,
    `> **Unprotected Main Branch opt-out is active (${stageLabel})**`,
    `>`,
    `> Running against \`${target}\` with both \`allowUnprotectedDefaultBranch: true\` and \`allow-unprotected-default-branch: true\`.`,
    ...(cleanReasons.length > 0 ? [">", ...cleanReasons.map((reason) => `> - ${reason}`)] : []),
    `>`,
    `> Human-only merge enforcement on \`${input.defaultBranch}\` is not verified by GitHub. ${hasUnverifiableAutoMerge ? "Verify `allow_auto_merge` is disabled in repository settings" : "Keep `allow_auto_merge` disabled"}, restrict who can push to \`${input.defaultBranch}\`, and re-enable Main Branch protection when your repository supports it.`,
    "",
  ];
  return {
    text,
    annotation: annotationCommand("warning", text),
    markdown: `${lines.join("\n")}\n`,
  };
};

export interface EngineerGuardInput {
  readonly mode: RunMode;
  readonly env: HostEnv;
  readonly provider?: HarnessId;
  readonly sandboxEnvFile?: string | undefined;
  readonly registry?: HarnessRegistry;
}

/**
 * Verifies Job 2 (`Engineer`) isolation: ZERO GitHub tokens, App keys, or
 * tracker credentials; in live mode at most ONE provider's credentials; in
 * simulated mode ZERO real provider credentials.
 */
export const validateEngineerContext = (input: EngineerGuardInput): string[] => {
  const registry = input.registry ?? getDefaultRegistry();
  const problems: string[] = [];

  for (const name of [...HOST_ONLY_KEYS, ...GITHUB_APP_KEYS]) {
    if (name in input.env) {
      problems.push(`${name} is set. Engineer job must hold zero GitHub or tracker credentials.`);
    }
  }
  for (const name of Object.keys(input.env)) {
    if (
      /^(GH|GITHUB)_/i.test(name) &&
      !SAFE_GITHUB_METADATA_VARS.has(name) &&
      !(HOST_ONLY_KEYS as readonly string[]).includes(name) &&
      !(GITHUB_APP_KEYS as readonly string[]).includes(name) &&
      /TOKEN|SECRET|KEY|PAT|AUTH|CREDENTIAL/i.test(name)
    ) {
      problems.push(`${name} is set. Engineer job must hold zero GitHub credentials.`);
    }
  }

  const allProviderVars = allProviderCredentialNames(registry);
  if (input.mode === "simulated") {
    for (const name of allProviderVars) {
      if (name in input.env) {
        problems.push(`${name} is set. Simulated Engineer must hold zero real provider credentials.`);
      }
    }
  } else {
    if (input.env.RUNNER_DEBUG === "1") {
      problems.push("Debug logging (RUNNER_DEBUG=1) must be off during live Engineer runs.");
    }
    if (input.provider !== undefined) {
      const allowed = new Set(hostVarsFor(input.provider, registry));
      for (const name of allProviderVars) {
        if (name in input.env && !allowed.has(name)) {
          problems.push(
            `${name} is set, but this Engineer job is scoped exclusively to provider "${input.provider}" (${[...allowed].join(", ")}).`,
          );
        }
      }
    }
  }

  problems.push(...checkSandboxEnvFile(input.sandboxEnvFile, registry));
  return problems;
};

export interface PublishGuardInput {
  readonly env: HostEnv;
  readonly registry?: HarnessRegistry;
}

const validateDeliveryWriteContext = (
  input: PublishGuardInput,
  options: { readonly jobName: string; readonly forbidLinearApiKey: boolean },
): string[] => {
  const registry = input.registry ?? getDefaultRegistry();
  const problems: string[] = [];
  for (const name of allProviderCredentialNames(registry)) {
    if (name in input.env) {
      problems.push(`${name} is set. ${options.jobName} must hold zero model provider credentials.`);
    }
  }
  for (const name of [...REVIEW_APP_KEYS, "GITHUB_REPORT_TOKEN"]) {
    if (name in input.env) {
      problems.push(`${name} is set. ${options.jobName} must never hold checks-only review App credentials.`);
    }
  }
  if (options.forbidLinearApiKey && "LINEAR_API_KEY" in input.env) {
    problems.push(`LINEAR_API_KEY is set. ${options.jobName} must hold only GitHub publish credentials.`);
  }
  return problems;
};

/**
 * Verifies Job 3 (`Publish`) and non-tracker publish-class stage (`Stack`,
 * `Save Fix Budget`) isolation: zero model provider credentials, zero
 * checks-only review App credentials, and zero Linear API keys.
 */
export const validatePublishContext = (input: PublishGuardInput): string[] =>
  validateDeliveryWriteContext(input, { jobName: "Publish job", forbidLinearApiKey: true });

/**
 * Verifies `Drain Stack Queue` isolation: Publish-class GitHub write token plus
 * optional tracker credentials (`LINEAR_API_KEY`), with zero model provider
 * credentials and zero checks-only review App credentials.
 */
export const validateDrainContext = (input: PublishGuardInput): string[] =>
  validateDeliveryWriteContext(input, { jobName: "Drain Stack Queue", forbidLinearApiKey: false });

export interface ReportGuardInput {
  readonly env: HostEnv;
  readonly registry?: HarnessRegistry;
}

/**
 * Verifies Job 4 (`Report`) isolation: checks-write-only authority, zero model
 * provider credentials, zero publish/claim App keys, and zero Linear API keys.
 */
export const validateReportContext = (input: ReportGuardInput): string[] => {
  const registry = input.registry ?? getDefaultRegistry();
  const problems: string[] = [];
  for (const name of allProviderCredentialNames(registry)) {
    if (name in input.env) {
      problems.push(`${name} is set. Report job must hold zero model provider credentials.`);
    }
  }
  for (const name of PUBLISH_APP_KEYS) {
    if (name in input.env) {
      problems.push(`${name} is set. Report job must never hold publish/claim App credentials.`);
    }
  }
  if ("LINEAR_API_KEY" in input.env) {
    problems.push("LINEAR_API_KEY is set. Report job must hold only checks-write GitHub credentials.");
  }
  return problems;
};

export interface SettleGuardInput {
  readonly env: HostEnv;
  readonly registry?: HarnessRegistry;
}

/**
 * Verifies Job 5 (`Settle Ticket`) isolation: it only updates the ticket, so it
 * holds zero model provider credentials and zero checks-only review App
 * credentials.
 */
export const validateSettleContext = (input: SettleGuardInput): string[] => {
  const registry = input.registry ?? getDefaultRegistry();
  const problems: string[] = [];
  for (const name of allProviderCredentialNames(registry)) {
    if (name in input.env) {
      problems.push(`${name} is set. Settle Ticket job must hold zero model provider credentials.`);
    }
  }
  for (const name of [...REVIEW_APP_KEYS, "GITHUB_REPORT_TOKEN"]) {
    if (name in input.env) {
      problems.push(`${name} is set. Settle Ticket job must never hold checks-only review App credentials.`);
    }
  }
  return problems;
};

/**
 * Verifies the Continue Drain job's isolation: it starts one workflow run and
 * nothing else, so it holds no provider, tracker, App-key, publish, or report
 * credential.
 */
export const validateContinueDrainContext = (input: SettleGuardInput): string[] => {
  const forbidden = [
    ...allProviderCredentialNames(input.registry ?? getDefaultRegistry()),
    ...PUBLISH_APP_KEYS,
    ...REVIEW_APP_KEYS,
    "GITHUB_TOKEN",
    "GITHUB_PUBLISH_TOKEN",
    "GITHUB_REPORT_TOKEN",
    "LINEAR_API_KEY",
  ];
  return forbidden
    .filter((name) => name in input.env)
    .map((name) => `${name} is set. Continue Drain must hold only an actions-write token.`);
};

export type DeliveryPlanParseResult =
  | { readonly ok: true; readonly plan: DeliveryPlanRecord }
  | { readonly ok: false; readonly reason: string };

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** Strictly validates a deserialised `delivery-plan.json` artifact record. */
export const parseDeliveryPlan = (raw: unknown): DeliveryPlanParseResult => {
  if (!isRecord(raw)) return { ok: false, reason: "delivery plan must be a JSON object" };
  if (raw.schemaVersion !== DELIVERY_PLAN_SCHEMA_VERSION) {
    return { ok: false, reason: `unsupported delivery plan schemaVersion "${String(raw.schemaVersion)}"` };
  }
  if (raw.mode !== "simulated" && raw.mode !== "live") {
    return { ok: false, reason: `invalid delivery plan mode "${String(raw.mode)}"` };
  }
  if (!isNonEmptyString(raw.repositoryId)) return { ok: false, reason: "delivery plan repositoryId must be non-empty" };
  if (!isNonEmptyString(raw.defaultBranch)) return { ok: false, reason: "delivery plan defaultBranch must be non-empty" };
  if (!isNonEmptyString(raw.runId)) return { ok: false, reason: "delivery plan runId must be non-empty" };
  if (typeof raw.shouldRun !== "boolean") return { ok: false, reason: "delivery plan shouldRun must be boolean" };
  if (typeof raw.stackMode !== "string" || !(STACK_MODES as readonly string[]).includes(raw.stackMode)) {
    return { ok: false, reason: `invalid delivery plan stackMode "${String(raw.stackMode)}"` };
  }
  if (typeof raw.autoDrain !== "boolean") return { ok: false, reason: "delivery plan autoDrain must be boolean" };

  if (raw.baseSha !== undefined && (typeof raw.baseSha !== "string" || !SHA_40.test(raw.baseSha))) {
    return { ok: false, reason: "delivery plan baseSha must be a 40-hex commit SHA" };
  }
  if (raw.policyDigest !== undefined && (typeof raw.policyDigest !== "string" || !SHA_64.test(raw.policyDigest))) {
    return { ok: false, reason: "delivery plan policyDigest must be a 64-hex SHA-256 digest" };
  }

  const simulatedReview = SIMULATED_REVIEWS.find((known) => known === raw.simulatedReview);
  if (raw.simulatedReview !== undefined && (simulatedReview === undefined || raw.mode !== "simulated")) {
    return { ok: false, reason: "delivery plan simulatedReview must be approve or reject, on a simulated plan only" };
  }

  const stackWork = raw.stackWork === undefined ? undefined : parsePlannedStackWork(raw.stackWork);
  if (stackWork === null) return { ok: false, reason: "delivery plan stackWork is invalid" };

  if (!isRecord(raw.providerTopology)) {
    return { ok: false, reason: "delivery plan providerTopology must be an object" };
  }
  const topo = raw.providerTopology;
  if (topo.mode !== "single-provider" && topo.mode !== "provider-separated") {
    return { ok: false, reason: `invalid providerTopology.mode "${String(topo.mode)}"` };
  }
  if (typeof topo.requiresProviderSplit !== "boolean") {
    return { ok: false, reason: "providerTopology.requiresProviderSplit must be boolean" };
  }
  if (topo.singleProvider !== null && (typeof topo.singleProvider !== "string" || !isHarnessId(topo.singleProvider))) {
    return { ok: false, reason: "providerTopology.singleProvider must be null or a valid harness ID" };
  }
  if (!Array.isArray(topo.activeHarnesses) || !topo.activeHarnesses.every((h) => typeof h === "string" && isHarnessId(h))) {
    return { ok: false, reason: "providerTopology.activeHarnesses must contain valid harness IDs" };
  }
  if (!isRecord(topo.roleProviders)) {
    return { ok: false, reason: "providerTopology.roleProviders must be an object" };
  }
  const rp = topo.roleProviders;
  if (
    typeof rp.implement !== "string" ||
    !isHarnessId(rp.implement) ||
    typeof rp.review !== "string" ||
    !isHarnessId(rp.review) ||
    typeof rp.fix !== "string" ||
    !isHarnessId(rp.fix) ||
    (rp.prWriter !== null && (typeof rp.prWriter !== "string" || !isHarnessId(rp.prWriter)))
  ) {
    return { ok: false, reason: "providerTopology.roleProviders must contain valid harness IDs" };
  }

  const plan: DeliveryPlanRecord = {
    schemaVersion: DELIVERY_PLAN_SCHEMA_VERSION,
    mode: raw.mode,
    repositoryId: raw.repositoryId,
    defaultBranch: raw.defaultBranch,
    runId: raw.runId,
    shouldRun: raw.shouldRun,
    ...(isNonEmptyString(raw.skipReason) ? { skipReason: raw.skipReason } : {}),
    ...(isNonEmptyString(raw.ticketId) ? { ticketId: raw.ticketId } : {}),
    ...(isNonEmptyString(raw.displayId) ? { displayId: raw.displayId } : {}),
    ...(isNonEmptyString(raw.branch) ? { branch: raw.branch } : {}),
    ...(isNonEmptyString(raw.baseBranch) ? { baseBranch: raw.baseBranch } : {}),
    ...(typeof raw.baseSha === "string" ? { baseSha: raw.baseSha } : {}),
    ...(typeof raw.policyDigest === "string" ? { policyDigest: raw.policyDigest } : {}),
    ...(isNonEmptyString(raw.configPath) ? { configPath: raw.configPath } : {}),
    providerTopology: {
      mode: topo.mode,
      requiresProviderSplit: topo.requiresProviderSplit,
      singleProvider: topo.singleProvider,
      activeHarnesses: topo.activeHarnesses,
      roleProviders: {
        implement: rp.implement,
        review: rp.review,
        fix: rp.fix,
        prWriter: rp.prWriter,
      },
    },
    stackMode: raw.stackMode as StackMode,
    autoDrain: raw.autoDrain,
    ...(simulatedReview === undefined ? {} : { simulatedReview }),
    ...(stackWork === undefined ? {} : { stackWork }),
  };
  return { ok: true, plan };
};

/** Strictly validates a deserialised `ticket-context.json` artifact record. */
export const parseTicketContext = (raw: unknown): TicketContextParseResult => {
  if (!isRecord(raw)) return { ok: false, reason: "ticket context must be a JSON object" };
  if (raw.schemaVersion !== DELIVERY_PLAN_SCHEMA_VERSION) {
    return { ok: false, reason: `unsupported ticket context schemaVersion "${String(raw.schemaVersion)}"` };
  }
  if (!isRecord(raw.ticket)) return { ok: false, reason: "ticket context ticket must be an object" };
  const t = raw.ticket;
  if (!isNonEmptyString(t.id)) return { ok: false, reason: "ticket context ticket.id must be non-empty" };
  if (!isNonEmptyString(t.displayId)) return { ok: false, reason: "ticket context ticket.displayId must be non-empty" };
  if (!isNonEmptyString(t.title)) return { ok: false, reason: "ticket context ticket.title must be non-empty" };
  if (typeof t.body !== "string") return { ok: false, reason: "ticket context ticket.body must be a string" };
  if (t.url !== undefined && t.url !== null && typeof t.url !== "string") {
    return { ok: false, reason: "ticket context ticket.url must be a string or null when present" };
  }
  if (t.state !== "open" && t.state !== "closed") {
    return { ok: false, reason: `invalid ticket context ticket.state "${String(t.state)}"` };
  }
  if (!Array.isArray(t.labels) || !t.labels.every((item) => typeof item === "string")) {
    return { ok: false, reason: "ticket context ticket.labels must be an array of strings" };
  }
  if (t.parentId !== null && !isNonEmptyString(t.parentId)) {
    return { ok: false, reason: "ticket context ticket.parentId must be null or a non-empty string" };
  }

  if (!Array.isArray(raw.comments)) return { ok: false, reason: "ticket context comments must be an array" };
  const comments: TicketComment[] = [];
  for (const item of raw.comments) {
    if (
      !isRecord(item) ||
      (item.id !== undefined && !isNonEmptyString(item.id)) ||
      !isNonEmptyString(item.author) ||
      typeof item.authorIsBot !== "boolean" ||
      !isNonEmptyString(item.association) ||
      typeof item.body !== "string" ||
      !isNonEmptyString(item.createdAt)
    ) {
      return {
        ok: false,
        reason: "each ticket context comment must have author, authorIsBot, association, body, and createdAt",
      };
    }
    comments.push({
      ...(item.id === undefined ? {} : { id: item.id }),
      author: item.author,
      authorIsBot: item.authorIsBot,
      association: item.association,
      body: item.body,
      createdAt: item.createdAt,
    });
  }

  let parent: ParentSpec | null = null;
  if (raw.parent !== null) {
    if (
      !isRecord(raw.parent) ||
      !isNonEmptyString(raw.parent.id) ||
      !isNonEmptyString(raw.parent.displayId) ||
      !isNonEmptyString(raw.parent.title) ||
      typeof raw.parent.body !== "string"
    ) {
      return { ok: false, reason: "ticket context parent must be null or a valid parent specification" };
    }
    parent = {
      id: raw.parent.id,
      displayId: raw.parent.displayId,
      title: raw.parent.title,
      body: raw.parent.body,
    };
  }

  if (!isRecord(raw.defaultBranch)) {
    return { ok: false, reason: "ticket context defaultBranch must be an object" };
  }
  if (!isNonEmptyString(raw.defaultBranch.name)) {
    return { ok: false, reason: "ticket context defaultBranch.name must be non-empty" };
  }
  if (typeof raw.defaultBranch.sha !== "string" || !SHA_40.test(raw.defaultBranch.sha)) {
    return { ok: false, reason: "ticket context defaultBranch.sha must be a 40-hex commit SHA" };
  }

  return {
    ok: true,
    context: {
      schemaVersion: DELIVERY_PLAN_SCHEMA_VERSION,
      ticket: {
        id: t.id,
        displayId: t.displayId,
        title: t.title,
        body: t.body,
        ...(t.url === undefined ? {} : { url: t.url }),
        state: t.state,
        labels: t.labels,
        parentId: t.parentId,
      },
      comments,
      parent,
      defaultBranch: {
        name: raw.defaultBranch.name,
        sha: raw.defaultBranch.sha,
      },
    },
  };
};

/** Escapes a message for a single GitHub Actions annotation command line. */
export const annotationCommand = (level: "notice" | "warning" | "error", message: string): string =>
  `::${level}::${message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}\n`;

/** Escapes a message for a single GitHub Actions `::error::` workflow command line. */
export const errorCommand = (message: string): string => annotationCommand("error", message);

/** Formats key/value pairs for `$GITHUB_OUTPUT` using collision-safe heredoc delimiters. */
export const formatGitHubOutputs = (
  outputs: Readonly<Record<string, string>>,
  delimiter = "SANDCASTLE_EOF",
): string => {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(outputs)) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) {
      throw new Error(`Invalid GitHub output name "${key}".`);
    }
    let safeDelimiter = delimiter;
    while (value.includes(safeDelimiter)) {
      safeDelimiter = `${safeDelimiter}_X`;
    }
    lines.push(`${key}<<${safeDelimiter}`, value, safeDelimiter);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
};
