/**
 * Live GitHub Actions Engineer stage runner (`role-scope`: `all`, `implement`,
 * `review`, `fix`, `pr-writer`).
 *
 * Security boundaries enforced here:
 * - Zero GitHub or issue-tracker credentials reach this job or any container.
 * - Unpacks `repo-base.bundle` (and prior `candidate.bundle` in provider-separated
 *   runs) into a disposable bare local origin so `gitWorkspace` retains its full
 *   isolated-clone, fsck-fetch, tamper-diff, and read-only review protections.
 * - Checks `.sandcastle/.env` inside the base commit before starting any container.
 * - Runs each model invocation in a fresh hardened container holding ONLY its
 *   single provider credential, and every project check in a fresh secret-free
 *   container (`--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--network=none`).
 * - Exports `checkpoint.json`, `candidate.bundle`, `check-evidence.json`, and
 *   `review-record.json` into `artifact-dir` for downstream stages (`Publish`).
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  createContainerSandboxRunner,
  DEFAULT_IMAGE_PULL_MS,
  ensureContainerImage,
  hostContainerUser,
} from "../adapters/agent-container.ts";
import { exportCandidateBundle, unpackEngineerOrigin } from "../adapters/candidate-bundle.ts";
import { createContainerCheckRunner, createContainerCliExec } from "../adapters/check-container.ts";
import { disableRepoAutoMaintenance, git, gitTry } from "../adapters/git.ts";
import { gitWorkspace, ORCHESTRATOR_GIT_FLAGS } from "../adapters/git-workspace.ts";
import { BUILTIN_HARNESS_ADAPTERS } from "../adapters/harness-adapters.ts";
import { agentRunner } from "../adapters/local-profile.ts";
import { createLiveSandboxProbe } from "../adapters/preflight-probes.ts";
import { removeTree } from "../adapters/remove-tree.ts";
import { loadBundledSkills } from "../adapters/skills-loader.ts";
import { assignmentFor } from "../adapters/usage-recorder.ts";
import type { CliResult } from "../cli/index.ts";
import { writeRunSummary } from "../cli/run-output.ts";
import {
  checkProviderMatchesScope,
  errorCommand,
  parseTicketContext,
  rolesForEngineerScope,
  type DeliveryPlanRecord,
  type EngineerRoleScope,
  type TicketContextRecord,
} from "../core/action-stages.ts";
import { containerCliEnvironment } from "../core/check-container.ts";
import type { CheckOutcome } from "../core/check-outcome.ts";
import {
  parseCheckpointRecord,
  type CheckpointRecord,
  type CheckpointStore,
} from "../core/checkpoint.ts";
import { brandLiveWriter, preflightFailureReasons, validateParentSpecification } from "../core/claim-gate.ts";
import type { ResolvedRunnerConfig } from "../core/config-schema.ts";
import { allProviderCredentialNames } from "../core/credential-guard.ts";
import { runTicket, type RunTicketResult } from "../core/delivery-engine.ts";
import { engineerFailureKind, type EngineerFailureKind } from "../core/engineer-failure.ts";
import {
  extractStreamProgress,
  formatElapsedDuration,
  formatGroupEnd,
  formatGroupStart,
  formatJsonlTranscriptLine,
  formatLiveProgressLine,
  renderStageSummaryTable,
  transcriptFileName,
  type EngineerStageKind,
  type EngineerStageMetric,
} from "../core/engineer-observability.ts";
import { checkSandboxEnvFile } from "../core/env-guard.ts";
import type { AgentRunResult, CheckCommandRunner } from "../core/git-workspace-port.ts";
import type { ExecutionLimits, HarnessId, ResolvedRoleAssignment } from "../core/harness-registry.ts";
import type { HarnessInvocationMode, HarnessUsage } from "../core/harness-runner.ts";
import {
  DEFAULT_QUEUE_POLICY,
  queuePolicyFromConfig,
  type IssueTrackerWriter,
  type QueueSnapshot,
  type ReadOnlyIssueTracker,
  type TrackedTicket,
} from "../core/issue-tracker.ts";
import { liveHostEnvForHarnesses } from "../core/live-preflight.ts";
import { createLiveProofAuthority } from "../core/live-proof.ts";
import { runStaticPreflight, type ProbeFn } from "../core/preflight.ts";
import { loaded } from "../core/pull-evidence.ts";
import { redactSecrets, secretValuesFrom } from "../core/redaction.ts";
import type { ReviewRecord } from "../core/review-verdict.ts";
import { DEFAULT_SANDBOX_IMAGE } from "../core/sandbox-policy.ts";
import { chargingFixes } from "../core/stack-automation.ts";
import { fixBudgetFor } from "../core/stack-queue.ts";
import { finishEngineerJob } from "./engineer-result.ts";

type HostEnv = Readonly<Record<string, string | undefined>>;

const RUNTIME_QUERY_MS = 20_000;
const LIVE_CHECK_LOG_LINE_CAP = 200;
const FAILED_OUTPUTS = { outcome: "failed", approved: "false", needs_fix: "false", checkpoint_path: "" } as const;

export interface LiveEngineerOptions {
  readonly cwd: string;
  readonly env: HostEnv;
  readonly config: ResolvedRunnerConfig;
  readonly plan: DeliveryPlanRecord | undefined;
  readonly roleScope: EngineerRoleScope;
  readonly provider?: HarnessId;
  readonly artifactDir?: string;
  /** Separate directory for secret-redacted diagnostic transcripts (never read by downstream jobs). */
  readonly diagnosticsDir?: string;
  /** Optional real-time log sink for live progress lines and `::group::` markers. */
  readonly writeLog?: (chunk: string) => void;
  readonly writeOutputs: (outputs: Readonly<Record<string, string>>) => void;
}

const writeJsonAtomic = (filePath: string, value: unknown): void => {
  mkdirSync(resolve(filePath, ".."), { recursive: true });
  const tempPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tempPath, filePath);
};

const readCheckpointJsonFile = (
  checkpointPath: string,
): { readonly ok: true; readonly record: CheckpointRecord } | { readonly ok: false; readonly reason: string } => {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(checkpointPath, "utf8")) as unknown;
  } catch (error) {
    return {
      ok: false,
      reason: `Invalid JSON in checkpoint.json: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return parseCheckpointRecord(raw);
};

const createArtifactCheckpointStore = (checkpointPath: string): CheckpointStore => ({
  load: () => {
    if (!existsSync(checkpointPath)) return Promise.resolve(null);
    const parsed = readCheckpointJsonFile(checkpointPath);
    if (!parsed.ok) return Promise.reject(new Error(`Invalid checkpoint at ${checkpointPath}: ${parsed.reason}`));
    return Promise.resolve(parsed.record);
  },
  save: (record) => {
    writeJsonAtomic(checkpointPath, record);
    return Promise.resolve();
  },
  clear: () => {
    rmSync(checkpointPath, { force: true });
    return Promise.resolve();
  },
});

const createOfflineTicketTracker = (
  trackerType: ResolvedRunnerConfig["tracker"]["type"],
  repositoryId: string,
  context: TicketContextRecord,
): ReadOnlyIssueTracker => {
  const trackedTicket: TrackedTicket = {
    id: context.ticket.id,
    displayId: context.ticket.displayId,
    title: context.ticket.title,
    body: context.ticket.body,
    ...(context.ticket.url === undefined ? {} : { url: context.ticket.url }),
    state: context.ticket.state,
    labels: context.ticket.labels,
    parentId: context.ticket.parentId,
    subIssueCount: 0,
    blockedBy: { status: "loaded", items: [] },
    blocking: { status: "loaded", items: [] },
  };
  return {
    trackerType,
    readQueueSnapshot: (readOptions = {}): Promise<QueueSnapshot> => {
      const explicitTicketId = readOptions.explicitTicketId ?? null;
      return Promise.resolve({
        trackerType,
        scope: repositoryId,
        policy: readOptions.policy ?? DEFAULT_QUEUE_POLICY,
        tickets: [trackedTicket],
        explicit:
          explicitTicketId === null
            ? null
            : explicitTicketId === trackedTicket.id
              ? { id: trackedTicket.id, displayId: trackedTicket.displayId, status: "found" }
              : { id: explicitTicketId, displayId: explicitTicketId, status: "not-found" },
        defaultBranch: loaded(context.defaultBranch),
        pulls: loaded([]),
        stacks: loaded([]),
      });
    },
    readParentSpec: (parentId) =>
      Promise.resolve(context.parent !== null && context.parent.id === parentId ? context.parent : null),
    readComments: (ticketId) =>
      Promise.resolve(ticketId === context.ticket.id ? context.comments : []),
  };
};

const createProbeDir = async (workDir: string): Promise<string> => {
  const dir = mkdtempSync(join(workDir, "probe-"));
  await git([...ORCHESTRATOR_GIT_FLAGS, "init", "--quiet", dir], { cwd: workDir });
  await disableRepoAutoMaintenance(dir);
  writeFileSync(join(dir, "AGENTS.md"), "# Preflight\n\nThis directory is only a connection test. Do not change anything.\n");
  return dir;
};

const redactJson = <T>(value: T, secrets: readonly string[]): T =>
  JSON.parse(redactSecrets(JSON.stringify(value), secrets)) as T;

const isOverlappingPath = (left: string, right: string): boolean => {
  const a = resolve(left);
  const b = resolve(right);
  if (a === b) return true;
  const relA = relative(a, b);
  const relB = relative(b, a);
  return (
    (relA !== "" && !relA.startsWith("..") && !isAbsolute(relA)) ||
    (relB !== "" && !relB.startsWith("..") && !isAbsolute(relB))
  );
};

const parseStageStats = (
  config: ResolvedRunnerConfig,
  stage: HarnessInvocationMode,
  assignment: ResolvedRoleAssignment,
  limits: ExecutionLimits,
  run: Pick<AgentRunResult, "lines" | "exitCode" | "timedOut">,
): { readonly turns?: number; readonly usage?: HarnessUsage } => {
  try {
    const parsed = BUILTIN_HARNESS_ADAPTERS[assignment.harness].parseOutput(
      { lines: run.lines, exitCode: run.exitCode, timedOut: run.timedOut },
      {
        harness: assignment.harness,
        mode: stage,
        modelId: assignment.modelId,
        prompt: "",
        credentialMode: assignment.credentialMode,
        env: {},
        limits,
        verifyAnsweringModel: false,
        registry: config.registry,
      },
    );
    return {
      ...(parsed.evidence.turns === undefined ? {} : { turns: parsed.evidence.turns }),
      ...(parsed.usage === undefined ? {} : { usage: parsed.usage }),
    };
  } catch {
    return {};
  }
};

const extractCheckOutcome = (result: RunTicketResult): CheckOutcome | undefined => {
  if (result.outcome === "refused") return undefined;
  return result.check ?? undefined;
};

const extractReviewRecord = (result: RunTicketResult, config: ResolvedRunnerConfig): ReviewRecord | undefined => {
  if (result.outcome === "approved" || result.outcome === "published" || result.outcome === "needs-fix") {
    return result.review;
  }
  if (result.outcome === "blocked" || result.outcome === "ready-for-review") {
    if (result.review !== undefined) return result.review;
    const rs = result.checkpoint?.reviewState;
    if (rs !== undefined) {
      return {
        status: rs.approvedEvidence !== undefined ? "approved" : result.outcome === "blocked" ? "blocked" : "changes-requested",
        fixCyclesRun: rs.fixCyclesRun,
        maxFixCycles: config.maxFixCycles,
        maxReviewParseRetries: config.maxReviewParseRetries,
        rounds: rs.rounds,
        remainingFindings: rs.outstandingFindings,
      };
    }
  }
  return undefined;
};

/** Executes the live Engineer stage inside hardened containers with zero GitHub credentials. */
export const runLiveEngineer = async (options: LiveEngineerOptions): Promise<CliResult> => {
  const { cwd, env, config, plan, roleScope, provider, artifactDir, diagnosticsDir, writeLog, writeOutputs } = options;
  const secrets = secretValuesFrom(env);
  const stageMetrics: EngineerStageMetric[] = [];
  const recordStage = (metric: EngineerStageMetric): void => {
    stageMetrics.push({ ...metric, durationMs: Math.round(metric.durationMs) });
  };
  const log = (chunk: string): void => {
    writeLog?.(chunk);
  };

  // Reported before each fix starts, so Drain counts a cycle even if this job dies during it.
  let fixCyclesRun = 0;
  const reportFixCycles = (): void => {
    writeOutputs({ fix_cycles_run: String(fixCyclesRun) });
  };
  reportFixCycles();

  if (artifactDir === undefined || artifactDir.trim() === "") {
    writeOutputs({ ...FAILED_OUTPUTS, failure_kind: "failed" });
    const safe = redactSecrets("Live Engineer requires INPUT_ARTIFACT-DIR pointing to the plan/stage artifact directory.", secrets);
    return { exitCode: 1, stdout: errorCommand(safe), stderr: `${safe}\n` };
  }
  const outDir = resolve(cwd, artifactDir);
  const diagDir = diagnosticsDir !== undefined && diagnosticsDir.trim() !== "" ? resolve(cwd, diagnosticsDir) : undefined;
  if (diagDir !== undefined && isOverlappingPath(outDir, diagDir)) {
    writeOutputs({ ...FAILED_OUTPUTS, failure_kind: "failed" });
    const safe = redactSecrets(
      `Diagnostics directory "${diagDir}" must be separate from artifact directory "${outDir}".`,
      secrets,
    );
    return { exitCode: 1, stdout: errorCommand(safe), stderr: `${safe}\n` };
  }
  if (diagDir !== undefined) {
    mkdirSync(diagDir, { recursive: true });
  }

  const appendTranscriptLine = (filePath: string | undefined, line: string): void => {
    if (filePath === undefined) return;
    const safe = filePath.endsWith(".jsonl") ? formatJsonlTranscriptLine(line, secrets) : redactSecrets(line, secrets);
    appendFileSync(filePath, `${safe}\n`, "utf8");
  };

  const writeDiagnosticsSummary = (): void => {
    if (diagDir === undefined || stageMetrics.length === 0) return;
    const redactedMetrics = redactJson(stageMetrics, secrets);
    writeJsonAtomic(join(diagDir, "stage-metrics.json"), redactedMetrics);
    const table = renderStageSummaryTable(stageMetrics, secrets);
    if (table !== "") {
      writeFileSync(join(diagDir, "stage-summary.md"), `${table}\n`, "utf8");
    }
  };

  const failClosed = (message: string, failureKind: EngineerFailureKind = "failed"): CliResult => {
    writeDiagnosticsSummary();
    writeOutputs({ ...FAILED_OUTPUTS, failure_kind: failureKind });
    const safe = redactSecrets(message, secrets);
    const stageTable = stageMetrics.length > 0 ? renderStageSummaryTable(stageMetrics, secrets) : "";
    if (stageTable !== "") {
      writeRunSummary(`## Sandcastle engineer (${roleScope})\n\n${safe}\n\n${stageTable}\n`, { env });
    }
    return { exitCode: 1, stdout: `${errorCommand(safe)}${stageTable}`, stderr: `${safe}\n` };
  };

  if (plan === undefined) {
    return failClosed("Live Engineer requires a validated delivery-plan.json (pass INPUT_PLAN-PATH).");
  }
  if (!plan.shouldRun || plan.ticketId === undefined || plan.branch === undefined || plan.baseBranch === undefined || plan.baseSha === undefined) {
    return failClosed("Delivery plan is missing ticketId, branch, baseBranch, or baseSha (or shouldRun is false).");
  }

  const checkCommand = config.checks.command?.trim() ?? "";
  if (checkCommand === "") {
    return failClosed("Missing checks.command in sandcastle-runner configuration.");
  }

  if (provider !== undefined) {
    const scopeProblems = checkProviderMatchesScope(provider, roleScope, config);
    if (scopeProblems.length > 0) {
      return failClosed(scopeProblems.join(" "));
    }
  }

  const ticketContextPath = join(outDir, "ticket-context.json");
  if (!existsSync(ticketContextPath)) {
    return failClosed(`Missing ticket-context.json at "${ticketContextPath}". Plan & Claim must export ticket context for live Engineer.`);
  }
  let rawTicketContext: unknown;
  try {
    rawTicketContext = JSON.parse(readFileSync(ticketContextPath, "utf8")) as unknown;
  } catch (error) {
    return failClosed(`Invalid JSON in ticket-context.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsedContext = parseTicketContext(rawTicketContext);
  if (!parsedContext.ok) {
    return failClosed(`Invalid ticket-context.json: ${parsedContext.reason}`);
  }
  const ticketContext = parsedContext.context;
  if (ticketContext.ticket.id !== plan.ticketId) {
    return failClosed(
      `Ticket context ID "${ticketContext.ticket.id}" does not match delivery plan ticket "${plan.ticketId}".`,
    );
  }
  const parentCheck = validateParentSpecification(ticketContext.parent);
  if (!parentCheck.ok) {
    return failClosed(`Refused live Engineer: ${parentCheck.reason}`);
  }

  const checkpointPath = join(outDir, "checkpoint.json");
  const candidateBundlePath = join(outDir, "candidate.bundle");
  let expectedPriorHead: string | undefined;

  if (roleScope === "review" || roleScope === "fix" || roleScope === "pr-writer") {
    if (!existsSync(checkpointPath)) {
      return failClosed(`Role scope "${roleScope}" requires a prior checkpoint.json in "${outDir}".`);
    }
    if (!existsSync(candidateBundlePath)) {
      return failClosed(`Role scope "${roleScope}" requires a prior candidate.bundle in "${outDir}".`);
    }
    const parsedCp = readCheckpointJsonFile(checkpointPath);
    if (!parsedCp.ok) {
      return failClosed(`Invalid prior checkpoint.json: ${parsedCp.reason}`);
    }
    if (parsedCp.record.headSha === null) {
      return failClosed(`Prior checkpoint.json for role scope "${roleScope}" has null headSha.`);
    }
    expectedPriorHead = parsedCp.record.headSha;
  }

  const runtime = config.container.runtime;
  const image = config.container.image ?? DEFAULT_SANDBOX_IMAGE;
  const effectiveConfig: ResolvedRunnerConfig = { ...config, container: { ...config.container, runtime, image } };
  const policy = queuePolicyFromConfig(effectiveConfig);

  const scopedRoles = rolesForEngineerScope(roleScope, effectiveConfig);
  const activeHarnesses = [
    ...new Set(
      scopedRoles
        .map((role) => effectiveConfig.roles[role]?.harness)
        .filter((h): h is HarnessId => h !== undefined),
    ),
  ];
  const hostEnv = liveHostEnvForHarnesses(env, activeHarnesses, effectiveConfig.registry);
  // Strip provider secrets from process.env once captured in hostEnv so git/container CLIs never inherit them.
  if (env === process.env) {
    for (const name of allProviderCredentialNames(effectiveConfig.registry)) {
      Reflect.deleteProperty(process.env, name);
    }
  }

  // The config and the credentials already decide these preflight stages, so refuse before the slow image pull.
  const staticStarted = performance.now();
  const staticPreflight = runStaticPreflight({
    mode: "live",
    config: effectiveConfig,
    hostEnv,
    // `scopedRoles` leaves out an unassigned pr-writer, so for "all" let preflight pick the roles and report it,
    // exactly as `runTicket` does.
    ...(roleScope === "all" ? {} : { roles: scopedRoles }),
  });
  if (!staticPreflight.ok) {
    const { report } = staticPreflight;
    const result: RunTicketResult = {
      outcome: "refused",
      ticketId: plan.ticketId,
      displayId: ticketContext.ticket.displayId,
      stage: "preflight",
      reasons: preflightFailureReasons(report),
      preflight: report,
    };
    recordStage({
      stage: "preflight",
      label: "preflight (static)",
      status: "failed",
      durationMs: performance.now() - staticStarted,
      detail: `refused at ${report.stage}`,
    });
    writeDiagnosticsSummary();
    writeOutputs({ ...FAILED_OUTPUTS, outcome: result.outcome, failure_kind: engineerFailureKind(result) });
    return finishEngineerJob({ result, roleScope, env, secrets, labels: policy.labels, stageMetrics });
  }

  const exec = createContainerCliExec();
  const info = await exec({
    command: runtime,
    args: ["info"],
    env: containerCliEnvironment(env),
    timeoutMs: RUNTIME_QUERY_MS,
  });
  if (info.exitCode !== 0) {
    return failClosed(
      `${runtime} is not available for live Engineer: ${info.error ?? (info.lines.slice(-1).join("") || "`info` failed")}.`,
      "docker-unavailable",
    );
  }

  // Pre-pull the sandbox image once under the 5-minute setup budget so cold GitHub Actions VMs
  // do not burn the 60s preflight probe timeout on a multi-GB image pull.
  const pullStarted = performance.now();
  const pullTranscriptPath = diagDir === undefined ? undefined : join(diagDir, transcriptFileName("image-pull", 0));
  log(formatGroupStart(`Image pull (${image})`, secrets));
  const ensured = await ensureContainerImage({
    runtime,
    image,
    exec,
    hostEnv: env,
    pullTimeoutMs: DEFAULT_IMAGE_PULL_MS,
    onLine: (line) => {
      appendTranscriptLine(pullTranscriptPath, line);
      log(formatLiveProgressLine("image-pull", performance.now() - pullStarted, line, secrets));
    },
  });
  recordStage({
    stage: "image-pull",
    label: "image-pull",
    status: ensured.ok ? "ok" : ensured.timedOut ? "timed-out" : "failed",
    durationMs: ensured.durationMs,
    detail: ensured.ok ? ensured.status : ensured.reason,
  });
  log(
    formatLiveProgressLine(
      "image-pull",
      ensured.durationMs,
      ensured.ok
        ? ensured.status === "present"
          ? `Image "${image}" already present locally.`
          : `Pulled image "${image}".`
        : ensured.reason,
      secrets,
    ),
  );
  log(formatGroupEnd());
  if (!ensured.ok) {
    return failClosed(ensured.reason, "image-pull");
  }

  const workDir = mkdtempSync(join(tmpdir(), "sandcastle-live-engineer-"));
  try {
    const unpacked = await unpackEngineerOrigin({
      workDir,
      baseBundlePath: join(outDir, "repo-base.bundle"),
      baseBranch: plan.baseBranch,
      baseSha: plan.baseSha,
      ...(existsSync(candidateBundlePath)
        ? {
            candidateBundlePath,
            branch: plan.branch,
            ...(expectedPriorHead === undefined ? {} : { expectedHeadSha: expectedPriorHead }),
          }
        : {}),
    });
    if (!unpacked.ok) {
      return failClosed(unpacked.reason);
    }

    // Refuse any forbidden secret/host key inside the consumer repository's `.sandcastle/.env` before starting any container.
    const bundledSandboxEnv = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "show", `${plan.baseSha}:.sandcastle/.env`], {
      cwd: unpacked.originDir,
    });
    if (bundledSandboxEnv.code === 0) {
      const envProblems = checkSandboxEnvFile(bundledSandboxEnv.stdout, effectiveConfig.registry);
      if (envProblems.length > 0) {
        return failClosed(envProblems.join(" "));
      }
    }

    const instructions = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "show", `${plan.baseSha}:AGENTS.md`], {
      cwd: unpacked.originDir,
    });

    const user = hostContainerUser();
    const sandboxRunner = createContainerSandboxRunner({
      runtime,
      exec,
      hostEnv: env,
      ...(user === undefined ? {} : { user }),
    });

    let activeCheckOnLine: ((line: string) => void) | undefined;
    const rawCheckRunner = createContainerCheckRunner({
      runtime,
      image,
      exec,
      hostEnv: env,
      resources: effectiveConfig.container.resources,
      selinuxLabel: runtime === "podman",
      onLine: (line) => {
        activeCheckOnLine?.(line);
      },
      ...(user === undefined ? {} : { user }),
    });

    let stageSeq = 0;
    let checkCount = 0;
    let reviewCount = 0;
    let fixCount = 0;

    const checkRunner: CheckCommandRunner = async (input) => {
      stageSeq += 1;
      checkCount += 1;
      const label = checkCount === 1 ? "check" : `check #${String(checkCount)}`;
      const transcriptPath =
        diagDir === undefined
          ? undefined
          : join(diagDir, transcriptFileName("check", stageSeq, checkCount === 1 ? undefined : String(checkCount)));
      const started = performance.now();
      let liveLines = 0;
      log(formatGroupStart(`${label} (${checkCommand})`, secrets));
      activeCheckOnLine = (line) => {
        appendTranscriptLine(transcriptPath, line);
        liveLines += 1;
        if (liveLines <= LIVE_CHECK_LOG_LINE_CAP) {
          log(formatLiveProgressLine(label, performance.now() - started, line, secrets));
        } else if (liveLines === LIVE_CHECK_LOG_LINE_CAP + 1) {
          log(formatLiveProgressLine(label, performance.now() - started, "further check output omitted from live log (see diagnostic transcript)", secrets));
        }
      };
      try {
        const res = await rawCheckRunner(input);
        const durationMs = performance.now() - started;
        const status = res.timedOut ? "timed-out" : res.exitCode === 0 ? "ok" : "failed";
        recordStage({ stage: "check", label, status, durationMs });
        log(
          formatLiveProgressLine(
            label,
            durationMs,
            res.timedOut
              ? "timed out"
              : `finished (${status}, exit=${String(res.exitCode ?? "unknown")})`,
            secrets,
          ),
        );
        return res;
      } finally {
        activeCheckOnLine = undefined;
        log(formatGroupEnd());
      }
    };

    let activeAgentStream:
      | {
          readonly label: string;
          readonly harness: HarnessId;
          readonly started: number;
          readonly transcriptPath: string | undefined;
        }
      | undefined;
    const baseRunAgent = agentRunner(effectiveConfig, sandboxRunner, {
      onLine: (_request, line) => {
        const active = activeAgentStream;
        if (active === undefined) return;
        appendTranscriptLine(active.transcriptPath, line);
        const progress = extractStreamProgress(active.harness, line, secrets);
        if (progress !== undefined) {
          log(formatLiveProgressLine(active.label, performance.now() - active.started, progress, secrets));
        }
      },
    });
    const runAgent = async (agentCwd: string, request: Parameters<typeof baseRunAgent>[1]): Promise<AgentRunResult> => {
      const assignment = assignmentFor(effectiveConfig, request);
      const mode: HarnessInvocationMode = request.mode ?? "implement";
      const stageKind: EngineerStageKind =
        mode === "review" || mode === "fix" || mode === "pr-writer" ? mode : "implement";
      stageSeq += 1;
      let label: string;
      let suffix: string | undefined;
      if (stageKind === "review") {
        reviewCount += 1;
        label = `review #${String(reviewCount)}`;
        suffix = String(reviewCount);
      } else if (stageKind === "fix") {
        fixCount += 1;
        label = `fix #${String(fixCount)}`;
        suffix = String(fixCount);
      } else {
        label = stageKind;
      }
      const transcriptPath =
        diagDir === undefined ? undefined : join(diagDir, transcriptFileName(stageKind, stageSeq, suffix));
      const started = performance.now();
      log(formatGroupStart(`${label} (${assignment.harness} / ${assignment.modelId})`, secrets));
      activeAgentStream = { label, harness: assignment.harness, started, transcriptPath };
      try {
        const run = await baseRunAgent(agentCwd, request);
        const durationMs = performance.now() - started;
        const limits = request.limits ?? assignment.limits;
        const stats = parseStageStats(effectiveConfig, mode, assignment, limits, run);
        const status = run.timedOut
          ? "timed-out"
          : run.sandboxFailed === true || (run.exitCode !== undefined && run.exitCode !== 0)
            ? "failed"
            : "ok";
        recordStage({
          stage: stageKind,
          label,
          status,
          durationMs,
          harness: assignment.harness,
          modelId: assignment.modelId,
          ...(stats.turns === undefined ? {} : { turns: stats.turns }),
          ...(stats.usage === undefined ? {} : { usage: stats.usage }),
        });
        const costNote =
          stats.usage?.reportedCostUsd === undefined ? "" : ` cost=$${stats.usage.reportedCostUsd.toFixed(4)}`;
        const turnNote = stats.turns === undefined ? "" : ` turns=${String(stats.turns)}`;
        log(
          formatLiveProgressLine(
            label,
            durationMs,
            `finished (${status}, ${formatElapsedDuration(durationMs)}${turnNote}${costNote})`,
            secrets,
          ),
        );
        return run;
      } finally {
        activeAgentStream = undefined;
        log(formatGroupEnd());
      }
    };

    const probeDir = await createProbeDir(workDir);
    const authority = createLiveProofAuthority("live-sandbox-adapter");
    let activeProbeStream:
      | {
          readonly label: string;
          readonly harness: HarnessId;
          readonly started: number;
          readonly transcriptPath: string | undefined;
        }
      | undefined;
    const rawProbe = createLiveSandboxProbe({
      repoDir: probeDir,
      config: effectiveConfig,
      runner: sandboxRunner,
      branchPrefix: "probe",
      authority,
      onLine: (_role, line) => {
        const active = activeProbeStream;
        if (active === undefined) return;
        appendTranscriptLine(active.transcriptPath, line);
        const progress = extractStreamProgress(active.harness, line, secrets);
        if (progress !== undefined) {
          log(formatLiveProgressLine(active.label, performance.now() - active.started, progress, secrets));
        }
      },
    });
    const probe: ProbeFn = async (request) => {
      const { assignment } = request;
      const label = `preflight (${assignment.role})`;
      const transcriptPath =
        diagDir === undefined ? undefined : join(diagDir, transcriptFileName("preflight", 0, assignment.role));
      const started = performance.now();
      log(formatGroupStart(`Preflight: ${assignment.role} (${assignment.harness} / ${assignment.modelId})`, secrets));
      activeProbeStream = { label, harness: assignment.harness, started, transcriptPath };
      try {
        const run = await rawProbe(request);
        const durationMs = performance.now() - started;
        const stats = parseStageStats(effectiveConfig, "probe", assignment, request.limits, run);
        const status = run.timedOut
          ? "timed-out"
          : run.sandboxFailed === true || (run.exitCode !== undefined && run.exitCode !== 0)
            ? "failed"
            : "ok";
        recordStage({
          stage: "preflight",
          label,
          status,
          durationMs,
          harness: assignment.harness,
          modelId: assignment.modelId,
          ...(stats.turns === undefined ? {} : { turns: stats.turns }),
          ...(stats.usage === undefined ? {} : { usage: stats.usage }),
        });
        log(
          formatLiveProgressLine(
            label,
            durationMs,
            `finished (${status}, ${formatElapsedDuration(durationMs)})`,
            secrets,
          ),
        );
        return run;
      } finally {
        activeProbeStream = undefined;
        log(formatGroupEnd());
      }
    };

    const tracker = createOfflineTicketTracker(effectiveConfig.tracker.type, plan.repositoryId, ticketContext);
    // Engineer holds ZERO GitHub/Linear credentials; stage labels are updated only by Plan & Claim / Publish / Report.
    const noopWriter: IssueTrackerWriter = {
      setStage: (ticketId, stage) =>
        Promise.resolve({ ticketId, stage, changed: false, addedLabels: [], removedLabels: [] }),
      postHandover: (ticketId) => Promise.resolve({ ticketId }),
      linkPullRequest: (ticketId) => Promise.resolve({ ticketId, linked: false }),
      markDone: (ticketId) => Promise.resolve({ ticketId, changed: false, addedLabels: [], removedLabels: [] }),
    };
    const checkpoints = createArtifactCheckpointStore(checkpointPath);
    const planBase = { branch: plan.baseBranch, sha: plan.baseSha };

    const result = await runTicket({
      mode: "live",
      repositoryId: plan.repositoryId,
      ticketId: plan.ticketId,
      runId: plan.runId,
      config: effectiveConfig,
      queuePolicy: policy,
      roleScope,
      stopAfterPrCopy:
        roleScope === "all" ||
        roleScope === "pr-writer" ||
        (roleScope === "review" && effectiveConfig.prCopyMode === "deterministic"),
      tracker,
      writer: brandLiveWriter(noopWriter),
      verifyLiveProof: authority.verifyPreflightProof,
      ...(plan.stackWork === undefined ? {} : { fixBudget: fixBudgetFor(plan.stackWork) }),
      workspace: chargingFixes(gitWorkspace({
        repoDir: unpacked.repoDir,
        worktreeRoot: join(workDir, "worktrees"),
        branchPrefix: policy.branchPrefix,
        checkCommand,
        checkLimitMs: effectiveConfig.checks.timeoutMs,
        checkRunner,
        runAgent,
      }), () => {
        fixCyclesRun += 1;
        reportFixCycles();
        return Promise.resolve();
      }),
      checkpoints,
      secrets,
      preflight: {
        kind: "run",
        hostEnv,
        probe,
        verifyRoleProof: authority.verifyRoleProof,
        mintPreflightProof: authority.mintPreflightProof,
      },
      prompt: {
        skills: loadBundledSkills(),
        checkCommand,
        ...(instructions.code === 0 ? { repoInstructions: instructions.stdout } : {}),
      },
      selectTicket: (snapshot, ticketId) => {
        const ticket = snapshot.tickets.find((candidate) => candidate.id === ticketId);
        if (ticket === undefined) {
          return { ok: false, reason: `Planned ticket "${ticketId}" was not found in ticket-context.json.` };
        }
        return { ok: true, ticket, base: planBase };
      },
    });

    // Ensure final checkpoint is persisted in artifact-dir.
    const finalCheckpoint: CheckpointRecord | undefined =
      result.outcome !== "refused" ? result.checkpoint : undefined;
    if (finalCheckpoint !== undefined) {
      writeJsonAtomic(checkpointPath, finalCheckpoint);
    }

    const succeeded =
      result.outcome === "approved" ||
      result.outcome === "ready-for-review" ||
      result.outcome === "needs-fix" ||
      result.outcome === "published";

    // Export candidate.bundle whenever the branch exists in local origin (required on every non-refused success).
    const branchRefCheck = await gitTry(
      [...ORCHESTRATOR_GIT_FLAGS, "rev-parse", "--verify", "--quiet", `refs/heads/${plan.branch}^{commit}`],
      { cwd: unpacked.originDir },
    );
    if (branchRefCheck.code === 0) {
      const exported = await exportCandidateBundle({
        originDir: unpacked.originDir,
        branch: plan.branch,
        bundlePath: candidateBundlePath,
      });
      if (!exported.ok && succeeded) {
        return failClosed(`Failed to export candidate.bundle: ${exported.reason}`);
      }
    } else if (succeeded) {
      return failClosed(`Expected branch "${plan.branch}" was not present in Engineer origin after ${roleScope}.`);
    }

    // Write check evidence when this scope ran verification checks (`all`, `implement`, `fix`),
    // preserving prior verified check evidence during read-only `review` / `pr-writer` jobs.
    const checkEvidencePath = join(outDir, "check-evidence.json");
    const ranChecksInScope = roleScope === "all" || roleScope === "implement" || roleScope === "fix";
    const check = extractCheckOutcome(result);
    if (ranChecksInScope || !existsSync(checkEvidencePath)) {
      const headSha = result.outcome === "refused" ? null : result.head;
      writeJsonAtomic(
        checkEvidencePath,
        redactJson(
          {
            outcome: result.outcome,
            roleScope,
            provider: provider ?? plan.providerTopology.singleProvider ?? effectiveConfig.roles.implement.harness,
            branch: plan.branch,
            baseBranch: plan.baseBranch,
            baseSha: plan.baseSha,
            headSha,
            checkCommand,
            ...(check === undefined ? {} : { check }),
          },
          secrets,
        ),
      );
    }

    // Write review record whenever review state exists.
    const review = extractReviewRecord(result, effectiveConfig);
    if (review !== undefined) {
      writeJsonAtomic(join(outDir, "review-record.json"), redactJson(review, secrets));
    }

    const approved = result.outcome === "approved" || result.outcome === "published";
    const needsFix = result.outcome === "needs-fix";
    writeOutputs({
      outcome: result.outcome,
      approved: approved ? "true" : "false",
      needs_fix: needsFix ? "true" : "false",
      checkpoint_path: existsSync(checkpointPath) ? checkpointPath : "",
      failure_kind: engineerFailureKind(result),
    });

    return finishEngineerJob({ result, roleScope, env, secrets, labels: policy.labels, stageMetrics });
  } finally {
    writeDiagnosticsSummary();
    removeTree(workDir);
  }
};
