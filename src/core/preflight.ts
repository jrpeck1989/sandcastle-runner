/**
 * Four-stage fail-fast preflight pipeline (`selection -> model-ids -> access -> probe`).
 *
 * In `live` mode, a passing preflight NEVER infers `"live"` from spoofable
 * stdout text alone: every role's `ProbeRun` must carry an unforgeable
 * `RoleLiveProof` verified via `verifyRoleProof`, and only when every active
 * role passes and matches its proof claims does `runPreflight` mint a
 * composite `LivePreflightProof`.
 */
import type { ClaimPreflightReport, ClaimProbeSource, RunMode } from "./claim-gate.ts";
import type { ResolvedRunnerConfig } from "./config-schema.ts";
import { checkContainerEnv, credentialPlan } from "./credential-guard.ts";
import type {
  ExecutionLimits,
  HarnessId,
  ResolvedRoleAssignment,
  Role,
} from "./harness-registry.ts";
import { checkAnsweringModel, readClientEvidence, type ClientEvidence } from "./live-evidence.ts";
import type {
  LivePreflightProof,
  LivePreflightProofMinter,
  RoleLiveProofVerifier,
  RoleProofBinding,
} from "./live-proof.ts";
import { buildProbePrompt, DEFAULT_PROBE_PROMPT_TEMPLATE, PROBE_ANSWER } from "./probe-prompt.ts";
import { classifyProbe, type ProbeFailure, type ProbeRun } from "./provider-result.ts";
import { sanitise } from "./redaction.ts";
import { checkSimulationReport, readSimulationReport } from "./simulated-clients.ts";

export const DEFAULT_PROBE_LIMITS: ExecutionLimits = {
  timeoutMs: 60_000,
  maxTurns: 1,
  maxBudgetUsd: 0.5,
};

export interface ProbeRequest {
  readonly assignment: ResolvedRoleAssignment;
  /** Exactly the variables this role's container may receive. */
  readonly env: Readonly<Record<string, string>>;
  readonly prompt: string;
  readonly limits: ExecutionLimits;
}

export type ProbeFn = (request: ProbeRequest) => Promise<ProbeRun>;

export type PreflightStage = "selection" | "model-ids" | "access" | "probe" | "ready";

export interface RolePreflightReport {
  readonly role: Role;
  readonly assignment?: ResolvedRoleAssignment;
  readonly harness?: HarnessId;
  readonly modelId?: string;
  readonly verified?: boolean;
  readonly status: "pass" | "fail" | "not-run";
  readonly failure?: ProbeFailure;
  readonly detail?: string;
  readonly evidence?: ClientEvidence;
  readonly source?: ClaimProbeSource;
  /** Set when this role reused a live probe from an earlier role with the exact same target. */
  readonly deduplicatedFrom?: Role;
}

export interface PreflightReport extends ClaimPreflightReport {
  readonly ready: boolean;
  readonly mode: RunMode;
  readonly stage: PreflightStage;
  readonly roles: readonly RolePreflightReport[];
  readonly probeSource: ClaimProbeSource;
  readonly liveProof?: LivePreflightProof;
}

export interface PreflightOptions {
  readonly mode: RunMode;
  readonly config: ResolvedRunnerConfig;
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly probe: ProbeFn;
  /** Optional subset of roles to preflight (used by provider-separated Engineer stages). Defaults to all active roles. */
  readonly roles?: readonly Role[];
  readonly probeLimits?: ExecutionLimits;
  readonly promptTemplate?: string;
  readonly requireVerifiedModels?: boolean;
  /** Required in live mode to verify each role's unforgeable RoleLiveProof. */
  readonly verifyRoleProof?: RoleLiveProofVerifier;
  /** Required in live mode to mint the composite LivePreflightProof after all roles pass. */
  readonly mintPreflightProof?: LivePreflightProofMinter;
  readonly now?: () => string;
  readonly repository?: string;
  readonly commitSha?: string;
}

const activeAssignments = (config: ResolvedRunnerConfig, roles?: readonly Role[]): ResolvedRoleAssignment[] => {
  const list: ResolvedRoleAssignment[] = [config.roles.implement, config.roles.review, config.roles.fix];
  if (config.roles["pr-writer"] !== undefined) list.push(config.roles["pr-writer"]);
  if (roles === undefined) return list;
  const wanted = new Set<Role>(roles);
  return list.filter((assignment) => wanted.has(assignment.role));
};

type FailureMap = Partial<Record<Role, { readonly failure: ProbeFailure; readonly detail: string }>>;

const recordFailure = (failures: FailureMap, role: Role, failure: ProbeFailure, detail: string) => {
  const existing = failures[role];
  failures[role] =
    existing === undefined ? { failure, detail } : { failure: existing.failure, detail: `${existing.detail} ${detail}` };
};

const probeTargetKey = (
  assignment: ResolvedRoleAssignment,
  env: Readonly<Record<string, string>>,
  config: ResolvedRunnerConfig,
): string =>
  JSON.stringify({
    harness: assignment.harness,
    modelId: assignment.modelId,
    credentialMode: assignment.credentialMode,
    effort: assignment.effort ?? null,
    envKeys: Object.keys(env).sort(),
    roleContainer: config.roleContainers[assignment.role] ?? null,
  });

const stopAt = (
  mode: RunMode,
  stage: PreflightStage,
  assignments: readonly ResolvedRoleAssignment[],
  failures: FailureMap,
): PreflightReport => ({
  ready: false,
  mode,
  stage,
  probeSource: "unknown",
  roles: assignments.map((assignment) => {
    const failed = failures[assignment.role];
    return failed === undefined
      ? {
          role: assignment.role,
          assignment,
          harness: assignment.harness,
          modelId: assignment.modelId,
          verified: assignment.verified,
          status: "not-run",
        }
      : {
          role: assignment.role,
          assignment,
          harness: assignment.harness,
          modelId: assignment.modelId,
          verified: assignment.verified,
          status: "fail",
          failure: failed.failure,
          detail: failed.detail,
        };
  }),
});

export type StaticPreflightOptions = Pick<
  PreflightOptions,
  "mode" | "config" | "hostEnv" | "roles" | "requireVerifiedModels"
>;

export type StaticPreflightResult =
  | {
      readonly ok: true;
      readonly assignments: readonly ResolvedRoleAssignment[];
      /** Exactly the variables each role's container may receive. */
      readonly plannedEnvs: ReadonlyMap<Role, Readonly<Record<string, string>>>;
    }
  | { readonly ok: false; readonly report: PreflightReport };

/**
 * Stages 1-3 (`selection -> model-ids -> access`). They need only the config and
 * the host environment, so a caller can refuse a run before it starts any slow
 * setup such as pulling the sandbox image.
 */
export const runStaticPreflight = (options: StaticPreflightOptions): StaticPreflightResult => {
  const { config, mode } = options;
  const assignments = activeAssignments(config, options.roles);
  const requireVerifiedModels = options.requireVerifiedModels ?? config.verifiedCapabilities.requireVerifiedModels;
  const refuse = (report: PreflightReport): StaticPreflightResult => ({ ok: false, report });

  // Stage 1: ensure pr-writer role is resolved whenever prCopyMode is "llm" and pr-writer is in scope.
  const needsPrWriter = options.roles === undefined || options.roles.includes("pr-writer");
  if (needsPrWriter && config.prCopyMode === "llm" && config.roles["pr-writer"] === undefined) {
    return refuse({
      ready: false,
      mode,
      stage: "selection",
      probeSource: "unknown",
      roles: [
        ...assignments.map((assignment) => ({
          role: assignment.role,
          assignment,
          harness: assignment.harness,
          modelId: assignment.modelId,
          verified: assignment.verified,
          status: "not-run" as const,
        })),
        {
          role: "pr-writer",
          status: "fail",
          failure: "invalid-selection",
          detail: 'prCopyMode is "llm" but no pr-writer model assignment was resolved',
        },
      ],
    });
  }

  // Stage 2: model-ids & live harness capability checks (selection already validated in config).
  const modelFailures: FailureMap = {};
  for (const assignment of assignments) {
    if (requireVerifiedModels && !assignment.verified) {
      recordFailure(
        modelFailures,
        assignment.role,
        "unverified-model-id",
        `model ID "${assignment.modelId}" on ${assignment.harness} is not marked verified`,
      );
    }
    if (mode === "live") {
      const harnessDef = config.registry.harnesses[assignment.harness];
      const override = config.verifiedCapabilities.harnesses[assignment.harness];
      const enabled = override?.enabled ?? true;
      const liveSupported = override?.liveSupported ?? harnessDef.liveSupported;
      if (!enabled) {
        recordFailure(modelFailures, assignment.role, "invalid-selection", `harness "${assignment.harness}" is disabled`);
      } else if (!liveSupported) {
        recordFailure(
          modelFailures,
          assignment.role,
          "invalid-selection",
          `harness "${assignment.harness}" is not enabled for live execution`,
        );
      }
    }
  }
  if (Object.keys(modelFailures).length > 0) {
    return refuse(stopAt(mode, "model-ids", assignments, modelFailures));
  }

  // Stage 3: strict per-role credential plan & container env isolation check.
  const plannedEnvs = new Map<Role, Readonly<Record<string, string>>>();
  const accessFailures: FailureMap = {};
  for (const assignment of assignments) {
    const plan = credentialPlan(assignment.harness, options.hostEnv, {
      registry: config.registry,
      credentialMode: assignment.credentialMode,
    });
    if (!plan.ok) {
      recordFailure(accessFailures, assignment.role, "missing-access", plan.reason);
      continue;
    }
    const problems = checkContainerEnv(assignment.harness, plan.env, {
      registry: config.registry,
      credentialMode: assignment.credentialMode,
    });
    if (problems.length > 0) {
      recordFailure(accessFailures, assignment.role, "credential-leak", problems.join(" "));
    } else {
      plannedEnvs.set(assignment.role, plan.env);
    }
  }
  if (Object.keys(accessFailures).length > 0) {
    return refuse(stopAt(mode, "access", assignments, accessFailures));
  }

  return { ok: true, assignments, plannedEnvs };
};

export const runPreflight = async (options: PreflightOptions): Promise<PreflightReport> => {
  const { config, mode } = options;
  const probeLimits = options.probeLimits ?? DEFAULT_PROBE_LIMITS;
  const promptTemplate = options.promptTemplate ?? DEFAULT_PROBE_PROMPT_TEMPLATE;

  const staticPreflight = runStaticPreflight(options);
  if (!staticPreflight.ok) return staticPreflight.report;
  const { assignments, plannedEnvs } = staticPreflight;

  // Stage 4: bounded probe per role (deduplicated for identical live probe targets).
  const roleReports: RolePreflightReport[] = [];
  const verifiedLiveRoles: RoleProofBinding[] = [];
  const liveProbeCache = new Map<
    string,
    { readonly primaryRole: Role; readonly report: RolePreflightReport; readonly verified: boolean }
  >();

  for (const assignment of assignments) {
    const roleEnv = plannedEnvs.get(assignment.role) ?? {};
    const liveKey = mode === "live" ? probeTargetKey(assignment, roleEnv, config) : undefined;
    const cached = liveKey === undefined ? undefined : liveProbeCache.get(liveKey);
    if (cached !== undefined) {
      if (cached.verified) {
        verifiedLiveRoles.push({
          role: assignment.role,
          harness: assignment.harness,
          modelId: assignment.modelId,
        });
      }
      roleReports.push({
        role: assignment.role,
        assignment,
        harness: assignment.harness,
        modelId: assignment.modelId,
        verified: assignment.verified,
        status: cached.report.status,
        deduplicatedFrom: cached.primaryRole,
        ...(cached.report.failure !== undefined ? { failure: cached.report.failure } : {}),
        ...(cached.report.detail !== undefined ? { detail: cached.report.detail } : {}),
        ...(cached.report.evidence !== undefined ? { evidence: cached.report.evidence } : {}),
        ...(cached.report.source !== undefined ? { source: cached.report.source } : {}),
      });
      continue;
    }

    const prompt = buildProbePrompt(assignment.role, promptTemplate);
    const run = await options.probe({
      assignment,
      env: roleEnv,
      prompt,
      limits: probeLimits,
    });

    if (mode === "simulated") {
      const simReport = readSimulationReport(run.lines);
      const isolation =
        run.sandboxFailed === true
          ? ({ ok: true } as const)
          : checkSimulationReport(assignment.harness, simReport, prompt, config.registry);
      const verdict = isolation.ok ? classifyProbe(assignment.harness, run, PROBE_ANSWER) : isolation;
      const source: ClaimProbeSource = simReport !== undefined ? "simulated" : "unknown";
      roleReports.push(
        verdict.ok
          ? {
              role: assignment.role,
              assignment,
              harness: assignment.harness,
              modelId: assignment.modelId,
              verified: assignment.verified,
              status: "pass",
              source,
            }
          : {
              role: assignment.role,
              assignment,
              harness: assignment.harness,
              modelId: assignment.modelId,
              verified: assignment.verified,
              status: "fail",
              failure: verdict.failure,
              detail: verdict.detail,
              source,
            },
      );
      continue;
    }

    // Live mode: verify structured result, answering model, AND unforgeable RoleLiveProof.
    const evidence = readClientEvidence(assignment.harness, run.lines);
    const answered = classifyProbe(assignment.harness, run, PROBE_ANSWER);
    const modelCheck = answered.ok ? checkAnsweringModel(assignment.harness, run.lines, assignment.modelId) : answered;

    let finalVerdict = modelCheck;
    let source: ClaimProbeSource = readSimulationReport(run.lines) !== undefined ? "simulated" : "unknown";

    if (finalVerdict.ok) {
      if (readSimulationReport(run.lines) !== undefined) {
        finalVerdict = {
          ok: false,
          failure: "harness-check",
          detail: "live preflight received simulated client output",
        };
      } else if (options.verifyRoleProof === undefined) {
        finalVerdict = {
          ok: false,
          failure: "harness-check",
          detail: "live preflight requires a trusted RoleLiveProof verifier",
        };
      } else {
        const claims = options.verifyRoleProof(run.liveProof);
        if (claims === undefined) {
          finalVerdict = {
            ok: false,
            failure: "harness-check",
            detail: "missing or untrusted RoleLiveProof token; live status cannot be inferred from stdout text",
          };
        } else if (
          claims.role !== assignment.role ||
          claims.harness !== assignment.harness ||
          claims.modelId !== assignment.modelId
        ) {
          finalVerdict = {
            ok: false,
            failure: "harness-check",
            detail: `RoleLiveProof claims (${claims.role}/${claims.harness}/${claims.modelId}) do not match role assignment (${assignment.role}/${assignment.harness}/${assignment.modelId})`,
          };
        } else {
          source = "live";
          verifiedLiveRoles.push({
            role: assignment.role,
            harness: assignment.harness,
            modelId: assignment.modelId,
          });
        }
      }
    }

    const report: RolePreflightReport = finalVerdict.ok
      ? {
          role: assignment.role,
          assignment,
          harness: assignment.harness,
          modelId: assignment.modelId,
          verified: assignment.verified,
          status: "pass",
          evidence,
          source,
        }
      : {
          role: assignment.role,
          assignment,
          harness: assignment.harness,
          modelId: assignment.modelId,
          verified: assignment.verified,
          status: "fail",
          failure: finalVerdict.failure,
          detail: finalVerdict.detail,
          evidence,
          source,
        };
    roleReports.push(report);
    if (liveKey !== undefined) {
      liveProbeCache.set(liveKey, { primaryRole: assignment.role, report, verified: finalVerdict.ok });
    }
  }

  const allPassed = roleReports.length > 0 && roleReports.every((role) => role.status === "pass");

  if (mode === "simulated") {
    const probeSource: ClaimProbeSource = roleReports.some((r) => r.source === "simulated") ? "simulated" : "unknown";
    return {
      ready: allPassed,
      mode,
      stage: allPassed ? "ready" : "probe",
      roles: roleReports,
      probeSource,
    };
  }

  const allLiveVerified =
    allPassed &&
    verifiedLiveRoles.length === assignments.length &&
    options.mintPreflightProof !== undefined;

  if (!allLiveVerified) {
    const stage: PreflightStage = allPassed ? "probe" : "probe";
    return {
      ready: false,
      mode,
      stage,
      roles: roleReports,
      probeSource: roleReports.some((r) => r.source === "simulated") ? "simulated" : "unknown",
    };
  }

  const liveProof = options.mintPreflightProof({
    issuedAt: (options.now ?? (() => new Date().toISOString()))(),
    roles: verifiedLiveRoles,
    ...(options.repository !== undefined ? { repository: options.repository } : {}),
    ...(options.commitSha !== undefined ? { commitSha: options.commitSha } : {}),
  });

  return {
    ready: true,
    mode,
    stage: "ready",
    roles: roleReports,
    probeSource: "live",
    liveProof,
  };
};

const safeCell = (text: string, secrets: readonly string[]): string =>
  sanitise(text, secrets, 300).replaceAll("|", "\\|").replaceAll("\n", " ");

/** Renders a redacted Markdown summary of a preflight run. */
export const renderPreflightSummary = (
  report: PreflightReport,
  secrets: readonly string[] = [],
  heading = `Sandcastle preflight (${report.mode})`,
): string => {
  const lines = [
    `## ${heading}`,
    "",
    report.ready
      ? "**Status:** PASS — every active role passed preflight"
      : `**Status:** FAIL — refused at stage \`${report.stage}\``,
    "",
    `- Mode: \`${report.mode}\``,
    `- Probe source: \`${report.probeSource}\``,
    `- Live proof token: ${report.liveProof !== undefined ? "minted" : "none"}`,
    "",
    "| Role | Harness | Model | Verified | Result | Detail |",
    "| --- | --- | --- | --- | --- | --- |",
    ...report.roles.map((role) => {
      const verified = role.verified === undefined ? "—" : role.verified ? "yes" : "no";
      const result = role.status === "fail" ? `fail (\`${role.failure ?? "unknown"}\`)` : role.status;
      const baseDetail =
        role.detail === undefined
          ? role.deduplicatedFrom === undefined
            ? "—"
            : `reused from ${role.deduplicatedFrom}`
          : role.deduplicatedFrom === undefined
            ? safeCell(role.detail, secrets)
            : `${safeCell(role.detail, secrets)} (reused from ${role.deduplicatedFrom})`;
      return `| ${role.role} | ${role.harness ?? "—"} | \`${role.modelId ?? "—"}\` | ${verified} | ${result} | ${baseDetail} |`;
    }),
    "",
  ];
  return lines.join("\n");
};

/** Produces a sanitised JSON-serialisable diagnostics object (never exposes opaque proof handles). */
export const formatPreflightDiagnostics = (
  report: PreflightReport,
  secrets: readonly string[] = [],
  extra: Readonly<Record<string, unknown>> = {},
) => ({
  ready: report.ready,
  mode: report.mode,
  stage: report.stage,
  probeSource: report.probeSource,
  liveProofMinted: report.liveProof !== undefined,
  roles: report.roles.map((role) => ({
    role: role.role,
    harness: role.harness,
    modelId: role.modelId,
    verified: role.verified,
    status: role.status,
    ...(role.failure !== undefined ? { failure: role.failure } : {}),
    ...(role.detail !== undefined ? { detail: sanitise(role.detail, secrets, 500) } : {}),
    ...(role.source !== undefined ? { source: role.source } : {}),
    ...(role.evidence !== undefined ? { evidence: role.evidence } : {}),
    ...(role.deduplicatedFrom !== undefined ? { deduplicatedFrom: role.deduplicatedFrom } : {}),
  })),
  ...extra,
});
