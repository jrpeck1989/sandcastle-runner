/**
 * Single-ticket delivery engine (`preflight -> claim -> implement -> verify -> review <-> fix`)
 * with independent fresh-context read-only review, structured finding accounting,
 * bounded fix cycles, versioned checkpoints, crash-resilient resume, parameterised
 * base branches for lightweight stacking, and unforgeable claim gating.
 *
 * Pure core module: all external I/O arrives through injected ports
 * (`IssueTracker`, `GitWorkspace`, `GitHost`, `CheckpointStore`, `Notifier`,
 * `Clock`, and `ProbeFn`). Zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import { errorMessage } from "./bounded-sandbox.ts";
import type { CheckOutcome } from "./check-outcome.ts";
import {
  CHECKPOINT_SCHEMA_VERSION,
  computePolicyDigest,
  evaluateCheckpointResume,
  type CheckpointRecord,
  type CheckpointStage,
  type CheckpointStore,
  type ReviewCheckpointState,
} from "./checkpoint.ts";
import {
  authoriseClaim,
  preflightFailureReasons,
  validateParentSpecification,
  type LiveRepositoryWriter,
  type SimulatedRepositoryWriter,
} from "./claim-gate.ts";
import type { ResolvedRunnerConfig } from "./config-schema.ts";
import { checkContainerEnv, credentialPlan } from "./credential-guard.ts";
import type { TicketId } from "./dependency-graph.ts";
import {
  buildRecoveryBranchName,
  noopNotifier,
  systemClock,
  type Clock,
  type GitHost,
  type Notifier,
} from "./engine-ports.ts";
import type { GitWorkspace, WorkSession } from "./git-workspace-port.ts";
import {
  canonicalUnderlyingModel,
  type ExecutionLimits,
  type ResolvedRoleAssignment,
} from "./harness-registry.ts";
import { renderHandover } from "./implement-handover.ts";
import {
  classifyImplementation,
  readAgentAnswerText,
  readAgentReport,
  type AgentReport,
  type BlockCode,
  type BlockReason,
} from "./implement-outcome.ts";
import { buildImplementPrompt } from "./implement-prompt.ts";
import { factoryBranch, planBranch, type BaseRef, type BranchBlockCode } from "./issue-branch.ts";
import {
  queuePolicyFromConfig,
  type IssueTrackerWriter,
  type ParentSpec,
  type QueuePolicy,
  type QueueSnapshot,
  type ReadOnlyIssueTracker,
  type TrackedTicket,
} from "./issue-tracker.ts";
import type {
  LivePreflightProofMinter,
  LivePreflightProofVerifier,
  RoleLiveProofVerifier,
} from "./live-proof.ts";
import type { PinnedSkills } from "./pinned-skills.ts";
import { runPreflight, type PreflightReport, type ProbeFn } from "./preflight.ts";
import { shortSha } from "./primitives.ts";
import { finalResult } from "./provider-result.ts";
import type { PublishResult } from "./publish-plan.ts";
import { previewQueue } from "./queue-preview.ts";
import { secretValuesFrom } from "./redaction.ts";
import {
  buildFixPrompt,
  buildReviewPrompt,
  extractAddressedFindingIds,
} from "./review-prompt.ts";
import {
  parseReviewVerdict,
  reconcileReviewVerdict,
  REVIEW_VERDICT_JSON_SCHEMA,
  validateReviewApproval,
  type ApprovedReviewEvidence,
  type FixCycleRecord,
  type ReconciledReviewVerdict,
  type ReviewFinding,
  type ReviewRecord,
  type ReviewRoundRecord,
} from "./review-verdict.ts";

export type RunTicketPreflightInput =
  | {
      readonly kind: "run";
      readonly hostEnv: Readonly<Record<string, string | undefined>>;
      readonly probe: ProbeFn;
      readonly probeLimits?: ExecutionLimits;
      readonly promptTemplate?: string;
      readonly requireVerifiedModels?: boolean;
      readonly verifyRoleProof?: RoleLiveProofVerifier;
      readonly mintPreflightProof?: LivePreflightProofMinter;
    }
  | {
      readonly kind: "report";
      readonly report: PreflightReport;
      readonly hostEnv: Readonly<Record<string, string | undefined>>;
    };

export interface RunTicketPromptConfig {
  readonly template?: string;
  readonly skills: PinnedSkills;
  readonly checkCommand: string;
  readonly repoInstructions?: string;
}

interface RunTicketDepsBase {
  readonly repositoryId: string;
  readonly ticketId: TicketId;
  readonly tracker: ReadOnlyIssueTracker;
  readonly workspace: GitWorkspace;
  readonly gitHost?: GitHost;
  readonly checkpoints?: CheckpointStore;
  readonly notifier?: Notifier;
  readonly clock?: Clock;
  readonly runId?: string;
  readonly config: ResolvedRunnerConfig;
  readonly queuePolicy?: QueuePolicy;
  /** Optional explicit base branch override for lightweight PR stacking. */
  readonly baseOverride?: BaseRef;
  readonly preflight: RunTicketPreflightInput;
  readonly prompt: RunTicketPromptConfig;
  readonly agentLimits?: ExecutionLimits;
  readonly reviewLimits?: ExecutionLimits;
  readonly fixLimits?: ExecutionLimits;
  /** When true, stops after verification and returns `ready-for-review` without running review/fix. */
  readonly stopAfterVerify?: boolean;
  /** Additional secret values to redact from tracker comments and diagnostics. */
  readonly secrets?: readonly string[];
  readonly runUrl?: string;
}

export type RunTicketDeps =
  | (RunTicketDepsBase & {
      readonly mode: "simulated";
      readonly writer: SimulatedRepositoryWriter<IssueTrackerWriter>;
    })
  | (RunTicketDepsBase & {
      readonly mode: "live";
      readonly writer: LiveRepositoryWriter<IssueTrackerWriter>;
      readonly verifyLiveProof: LivePreflightProofVerifier;
    });

export type RefusalStage = "eligibility" | "preflight" | "authorisation" | "ticket" | "base";

export interface RefusedResult {
  readonly outcome: "refused";
  readonly ticketId: TicketId;
  readonly displayId: string;
  readonly stage: RefusalStage;
  readonly reasons: readonly string[];
  readonly preflight?: PreflightReport;
}

export interface HandoverWrites {
  readonly labelled: boolean;
  readonly commented: boolean;
  readonly failures: readonly string[];
}

export interface BlockedResult {
  readonly outcome: "blocked";
  readonly ticketId: TicketId;
  readonly displayId: string;
  readonly issue: number;
  readonly branch: string;
  readonly base: BaseRef | null;
  readonly head: string | null;
  readonly published: PublishResult["status"] | "not-attempted";
  readonly resumed: boolean;
  readonly newCommits: number;
  readonly check: CheckOutcome | null;
  readonly reasons: readonly BlockReason[];
  readonly recoveryRef?: string;
  readonly review?: ReviewRecord;
  readonly remainingFindings?: readonly ReviewFinding[];
  readonly checkpoint?: CheckpointRecord;
  readonly handover: HandoverWrites;
}

export type BlockedRun = Omit<BlockedResult, "handover">;

export interface ReadyResult {
  readonly outcome: "ready-for-review";
  readonly ticketId: TicketId;
  readonly displayId: string;
  readonly issue: number;
  readonly branch: string;
  readonly base: BaseRef;
  readonly head: string;
  readonly resumed: boolean;
  readonly resumedFromCheckpoint: boolean;
  readonly newCommits: number;
  readonly checkpoint?: CheckpointRecord;
  readonly next: "independent-review";
}

export interface ApprovedResult {
  readonly outcome: "approved";
  readonly ticketId: TicketId;
  readonly displayId: string;
  readonly issue: number;
  readonly branch: string;
  readonly base: BaseRef;
  readonly head: string;
  readonly resumed: boolean;
  readonly resumedFromCheckpoint: boolean;
  readonly newCommits: number;
  readonly fixCyclesRun: number;
  readonly check: CheckOutcome;
  readonly review: ReviewRecord;
  readonly approval: ApprovedReviewEvidence;
  readonly checkpoint?: CheckpointRecord;
  readonly next: "pr-copy";
}

export type RunTicketResult = RefusedResult | BlockedResult | ReadyResult | ApprovedResult;

export type TicketSelection =
  | { readonly ok: true; readonly ticket: TrackedTicket; readonly base: BaseRef }
  | { readonly ok: false; readonly reason: string };

/** Applies queue-preview eligibility rules to a single requested ticket, honoring an explicit stacked base override. */
export const selectForImplementation = (
  snapshot: QueueSnapshot,
  ticketId: TicketId,
  baseOverride?: BaseRef,
): TicketSelection => {
  const preview = previewQueue(snapshot);
  const ticket = snapshot.tickets.find((candidate) => candidate.id === ticketId);
  const { next } = preview;
  if (ticket === undefined || next?.id !== ticketId) {
    const verdict = preview.explicit?.verdict;
    const skipped = verdict?.kind === "skip" ? ` (${verdict.code})` : "";
    return { ok: false, reason: `${preview.nextReason}${skipped}` };
  }
  if (next.action.kind !== "start") {
    return {
      ok: false,
      reason: `${ticket.displayId} needs a repair on PR #${String(next.action.pull)}, not a fresh implementation`,
    };
  }
  const base: BaseRef = baseOverride ?? { branch: next.action.base.branch, sha: next.action.base.sha };
  return { ok: true, ticket, base };
};

const parseNumericIssueId = (ticketId: TicketId): number | null => {
  const stripped = ticketId.replace(/^#/, "").trim();
  if (/^[1-9]\d{0,8}$/.test(stripped)) return Number(stripped);
  const trailing = /(\d{1,9})$/.exec(stripped);
  if (trailing?.[1] !== undefined) {
    const parsed = Number(trailing[1]);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
};

const branchBlockToBlockCode = (code: BranchBlockCode): BlockCode => code;

const WRITE_TRIES = 2;
const BUDGET_ERROR_RE = /error_max_turns|error_max_budget|max[ _-]turns|budget/i;

const safeNotify = async (notifier: Notifier, event: Parameters<Notifier["notify"]>[0]): Promise<void> => {
  try {
    await notifier.notify(event);
  } catch {
    // Notification delivery failures must never break state transitions or claim release.
  }
};

const loadParentSpec = async (
  tracker: ReadOnlyIssueTracker,
  snapshot: QueueSnapshot,
  ticket: TrackedTicket,
): Promise<{ readonly ok: true; readonly parent: ParentSpec | null } | { readonly ok: false; readonly reason: string }> => {
  if (ticket.parentId === null) return { ok: true, parent: null };
  const fromTracker = await tracker.readParentSpec(ticket.parentId);
  if (fromTracker !== null) return { ok: true, parent: fromTracker };
  const fromSnapshot = snapshot.tickets.find((candidate) => candidate.id === ticket.parentId);
  if (fromSnapshot !== undefined) {
    return {
      ok: true,
      parent: {
        id: fromSnapshot.id,
        displayId: fromSnapshot.displayId,
        title: fromSnapshot.title,
        body: fromSnapshot.body,
      },
    };
  }
  return {
    ok: false,
    reason: `${ticket.displayId} names ${ticket.parentId} as its parent specification, but it could not be read; safety constraints must reach the agent before claiming`,
  };
};

const resolveIsolatedRoleEnv = (
  assignment: ResolvedRoleAssignment,
  hostEnv: Readonly<Record<string, string | undefined>>,
  config: ResolvedRunnerConfig,
): { readonly ok: true; readonly env: Readonly<Record<string, string>> } | { readonly ok: false; readonly reasons: readonly string[] } => {
  const creds = credentialPlan(assignment.harness, hostEnv, {
    registry: config.registry,
    credentialMode: assignment.credentialMode,
  });
  if (!creds.ok) {
    return { ok: false, reasons: [creds.reason] };
  }
  const problems = checkContainerEnv(assignment.harness, creds.env, {
    registry: config.registry,
    credentialMode: assignment.credentialMode,
  });
  if (problems.length > 0) {
    return { ok: false, reasons: problems };
  }
  return { ok: true, env: creds.env };
};

const checkDistinctReviewerInvariant = (
  config: ResolvedRunnerConfig,
  implementAssignment: ResolvedRoleAssignment,
  fixAssignment: ResolvedRoleAssignment,
  reviewAssignment: ResolvedRoleAssignment,
): string | null => {
  if (!config.requireDistinctReviewer) return null;
  const reviewModel = canonicalUnderlyingModel(reviewAssignment.modelId, reviewAssignment.underlyingModel);
  const implementModel = canonicalUnderlyingModel(implementAssignment.modelId, implementAssignment.underlyingModel);
  const fixModel = canonicalUnderlyingModel(fixAssignment.modelId, fixAssignment.underlyingModel);
  if (reviewModel === implementModel) {
    return `independent reviewer underlying model "${reviewModel}" must differ from implementer model "${implementModel}" while requireDistinctReviewer is enabled`;
  }
  if (reviewModel === fixModel) {
    return `independent reviewer underlying model "${reviewModel}" must differ from fixer model "${fixModel}" while requireDistinctReviewer is enabled`;
  }
  return null;
};

/**
 * Executes the single-ticket `preflight -> claim -> implement -> verify -> review <-> fix`
 * delivery engine through injected ports.
 */
export const runTicket = async (deps: RunTicketDeps): Promise<RunTicketResult> => {
  const clock: Clock = deps.clock ?? systemClock();
  const notifier: Notifier = deps.notifier ?? noopNotifier;
  const policy: QueuePolicy = deps.queuePolicy ?? queuePolicyFromConfig(deps.config);
  const runId = deps.runId ?? `run-${String(clock.nowMs())}`;
  const secrets = [...(deps.secrets ?? []), ...secretValuesFrom(deps.preflight.hostEnv)];

  let displayId = /^[0-9]+$/.test(deps.ticketId) ? `#${deps.ticketId}` : deps.ticketId;

  const refuse = async (
    stage: RefusalStage,
    reasons: readonly string[],
    preflight?: PreflightReport,
  ): Promise<RefusedResult> => {
    await safeNotify(notifier, {
      type: "refused",
      repositoryId: deps.repositoryId,
      ticketId: deps.ticketId,
      stage,
      reasons,
      runId,
      timestamp: clock.nowIso(),
    });
    return {
      outcome: "refused",
      ticketId: deps.ticketId,
      displayId,
      stage,
      reasons,
      ...(preflight === undefined ? {} : { preflight }),
    };
  };

  // 1. Initial eligibility & pre-model ticket/parent validation (zero model calls on failure).
  const initialSnapshot = await deps.tracker.readQueueSnapshot({ explicitTicketId: deps.ticketId, policy });
  const initialSelection = selectForImplementation(initialSnapshot, deps.ticketId, deps.baseOverride);
  if (!initialSelection.ok) {
    return refuse("eligibility", [initialSelection.reason]);
  }
  displayId = initialSelection.ticket.displayId;

  const issueNumber = parseNumericIssueId(deps.ticketId);
  if (issueNumber === null) {
    return refuse("ticket", [`ticket ID "${deps.ticketId}" does not contain a valid positive numeric issue identifier`]);
  }

  const initialParent = await loadParentSpec(deps.tracker, initialSnapshot, initialSelection.ticket);
  if (!initialParent.ok) {
    return refuse("ticket", [initialParent.reason]);
  }
  const initialParentCheck = validateParentSpecification(
    initialParent.parent === null
      ? null
      : { id: initialParent.parent.displayId, title: initialParent.parent.title, body: initialParent.parent.body },
  );
  if (!initialParentCheck.ok) {
    return refuse("ticket", [initialParentCheck.reason]);
  }

  // Runtime defense-in-depth: verify distinct reviewer invariant before making any model call.
  if (deps.stopAfterVerify !== true) {
    const configDistinctError = checkDistinctReviewerInvariant(
      deps.config,
      deps.config.roles.implement,
      deps.config.roles.fix,
      deps.config.roles.review,
    );
    if (configDistinctError !== null) {
      return refuse("preflight", [configDistinctError]);
    }
  }

  // 2. Model preflight (always runs with verified model checks enforced by config/mode).
  const report: PreflightReport =
    deps.preflight.kind === "report"
      ? deps.preflight.report
      : await runPreflight({
          mode: deps.mode,
          config: deps.config,
          hostEnv: deps.preflight.hostEnv,
          probe: deps.preflight.probe,
          ...(deps.preflight.probeLimits === undefined ? {} : { probeLimits: deps.preflight.probeLimits }),
          ...(deps.preflight.promptTemplate === undefined ? {} : { promptTemplate: deps.preflight.promptTemplate }),
          ...(deps.preflight.requireVerifiedModels === undefined
            ? {}
            : { requireVerifiedModels: deps.preflight.requireVerifiedModels }),
          ...(deps.preflight.verifyRoleProof === undefined ? {} : { verifyRoleProof: deps.preflight.verifyRoleProof }),
          ...(deps.preflight.mintPreflightProof === undefined
            ? {}
            : { mintPreflightProof: deps.preflight.mintPreflightProof }),
          now: () => clock.nowIso(),
          repository: deps.repositoryId,
        });

  if (!report.ready) {
    return refuse("preflight", preflightFailureReasons(report), report);
  }

  // 3. Re-read queue state (tracker may have changed during probes).
  const snapshot = await deps.tracker.readQueueSnapshot({ explicitTicketId: deps.ticketId, policy });
  const selected = selectForImplementation(snapshot, deps.ticketId, deps.baseOverride);
  if (!selected.ok) {
    return refuse("eligibility", [selected.reason], report);
  }
  displayId = selected.ticket.displayId;

  const loadedParent = await loadParentSpec(deps.tracker, snapshot, selected.ticket);
  if (!loadedParent.ok) {
    return refuse("ticket", [loadedParent.reason], report);
  }

  const parentForClaimGate =
    loadedParent.parent === null
      ? null
      : { id: loadedParent.parent.displayId, title: loadedParent.parent.title, body: loadedParent.parent.body };

  // 4. Unforgeable claim gate (mode <-> writer brand, live proof token, parent spec, verified capabilities).
  const gate =
    deps.mode === "simulated"
      ? authoriseClaim({
          mode: "simulated",
          writer: deps.writer,
          report,
          registry: deps.config.registry,
          verifiedCapabilities: deps.config.verifiedCapabilities,
          parentSpec: parentForClaimGate,
        })
      : authoriseClaim({
          mode: "live",
          writer: deps.writer,
          verifyLiveProof: deps.verifyLiveProof,
          report,
          registry: deps.config.registry,
          verifiedCapabilities: deps.config.verifiedCapabilities,
          parentSpec: parentForClaimGate,
        });
  if (!gate.ok) {
    return refuse("authorisation", gate.reasons, report);
  }

  const implementAssignment = report.roles.find((role) => role.role === "implement")?.assignment;
  const reviewAssignment = report.roles.find((role) => role.role === "review")?.assignment;
  const fixAssignment = report.roles.find((role) => role.role === "fix")?.assignment;
  if (implementAssignment === undefined) {
    return refuse("preflight", ["the preflight resolved no model assignment for implementation"], report);
  }
  if (deps.stopAfterVerify !== true && (reviewAssignment === undefined || fixAssignment === undefined)) {
    return refuse("preflight", ["the preflight must resolve review and fix role assignments"], report);
  }
  if (deps.stopAfterVerify !== true && reviewAssignment !== undefined && fixAssignment !== undefined) {
    const distinctError = checkDistinctReviewerInvariant(
      deps.config,
      implementAssignment,
      fixAssignment,
      reviewAssignment,
    );
    if (distinctError !== null) {
      return refuse("preflight", [distinctError], report);
    }
  }

  const implementCredentials = resolveIsolatedRoleEnv(implementAssignment, deps.preflight.hostEnv, deps.config);
  if (!implementCredentials.ok) {
    return refuse("preflight", implementCredentials.reasons, report);
  }

  let reviewCredentials: Readonly<Record<string, string>> = {};
  let fixCredentials: Readonly<Record<string, string>> = {};
  if (deps.stopAfterVerify !== true && reviewAssignment !== undefined && fixAssignment !== undefined) {
    const revCreds = resolveIsolatedRoleEnv(reviewAssignment, deps.preflight.hostEnv, deps.config);
    if (!revCreds.ok) return refuse("preflight", revCreds.reasons, report);
    const fCreds = resolveIsolatedRoleEnv(fixAssignment, deps.preflight.hostEnv, deps.config);
    if (!fCreds.ok) return refuse("preflight", fCreds.reasons, report);
    reviewCredentials = revCreds.env;
    fixCredentials = fCreds.env;
  }

  const branch = factoryBranch(issueNumber, policy.branchPrefix);
  const comments = await deps.tracker.readComments(deps.ticketId);
  const promptTicket = {
    id: selected.ticket.id,
    displayId: selected.ticket.displayId,
    title: selected.ticket.title,
    body: selected.ticket.body,
    comments,
    parent: loadedParent.parent,
  };
  const builtPrompt = buildImplementPrompt({
    ...(deps.prompt.template === undefined ? {} : { template: deps.prompt.template }),
    ticket: promptTicket,
    skills: deps.prompt.skills,
    branch,
    baseBranch: selected.base.branch,
    checkCommand: deps.prompt.checkCommand,
    ...(deps.prompt.repoInstructions === undefined ? {} : { repoInstructions: deps.prompt.repoInstructions }),
  });
  if (!builtPrompt.ok) {
    return refuse("ticket", [builtPrompt.reason], report);
  }

  // 5. Inspect git workspace and plan branch creation/resume.
  const facts = await deps.workspace.inspect(issueNumber, selected.base);
  const plan = planBranch(facts);
  if (plan.kind === "refuse") {
    return refuse("base", [plan.reason], report);
  }

  const policyDigest = computePolicyDigest({
    config: deps.config,
    checkCommand: deps.prompt.checkCommand,
    skillsCommit: deps.prompt.skills.commit,
  });

  const existingCheckpoint =
    deps.checkpoints === undefined ? null : await deps.checkpoints.load(deps.repositoryId, deps.ticketId);

  let attempt = 1;
  let checkpointToSave: CheckpointRecord | undefined;

  const saveCheckpoint = async (
    stage: CheckpointStage,
    fields: {
      readonly base: BaseRef;
      readonly headSha: string | null;
      readonly round?: number;
      readonly checkStatus?: CheckOutcome["status"];
      readonly newCommits?: number;
      readonly recoveryRef?: string;
      readonly blockReasons?: readonly BlockReason[];
      readonly reviewState?: ReviewCheckpointState;
    },
  ): Promise<CheckpointRecord> => {
    const record: CheckpointRecord = {
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      repositoryId: deps.repositoryId,
      ticketId: deps.ticketId,
      branch,
      baseBranch: fields.base.branch,
      baseSha: fields.base.sha,
      headSha: fields.headSha,
      policyDigest,
      stage,
      round: fields.round ?? 0,
      runId,
      attempt,
      updatedAt: clock.nowIso(),
      ...(fields.checkStatus === undefined ? {} : { checkStatus: fields.checkStatus }),
      ...(fields.newCommits === undefined ? {} : { newCommits: fields.newCommits }),
      ...(fields.recoveryRef === undefined ? {} : { recoveryRef: fields.recoveryRef }),
      ...(fields.blockReasons === undefined ? {} : { blockReasons: fields.blockReasons }),
      ...(fields.reviewState === undefined ? {} : { reviewState: fields.reviewState }),
    };
    checkpointToSave = record;
    if (deps.checkpoints !== undefined) {
      await deps.checkpoints.save(record);
    }
    return record;
  };

  /** Executes a tracker write with bounded retry (2 tries). Never throws. */
  const attemptWrite = async (write: () => Promise<unknown>): Promise<string | null> => {
    let lastError = "";
    for (let tries = 0; tries < WRITE_TRIES; tries += 1) {
      try {
        await write();
        return null;
      } catch (error) {
        lastError = errorMessage(error);
      }
    }
    return lastError;
  };

  const block = async (
    runData: Omit<BlockedRun, "outcome" | "ticketId" | "displayId" | "issue" | "branch">,
  ): Promise<BlockedResult> => {
    const run: BlockedRun = {
      outcome: "blocked",
      ticketId: deps.ticketId,
      displayId,
      issue: issueNumber,
      branch,
      ...runData,
    };
    const labelError = await attemptWrite(() => deps.writer.target.setStage(deps.ticketId, "blocked"));
    const body = renderHandover(run, {
      secrets,
      labels: policy.labels,
      ...(deps.runUrl === undefined ? {} : { runUrl: deps.runUrl }),
      ...(labelError === null ? {} : { labelError }),
    });
    const commentError = await attemptWrite(() => deps.writer.target.postHandover(deps.ticketId, body));
    await safeNotify(notifier, {
      type: "blocked",
      repositoryId: deps.repositoryId,
      ticketId: deps.ticketId,
      branch,
      headSha: run.head,
      ...(run.recoveryRef === undefined ? {} : { recoveryRef: run.recoveryRef }),
      reasons: run.reasons,
      runId,
      timestamp: clock.nowIso(),
    });
    return {
      ...run,
      handover: {
        labelled: labelError === null,
        commented: commentError === null,
        failures: [
          ...(labelError === null ? [] : [`could not label ${displayId} ${policy.labels.blocked}: ${labelError}`]),
          ...(commentError === null ? [] : [`could not post handover comment on ${displayId}: ${commentError}`]),
        ],
      },
    };
  };

  // Pre-claim branch block (base-drift, base-record-forged, missing-base-record, wrong-issue-record, history-rewritten).
  if (plan.kind === "block") {
    const existingBase =
      facts.existing?.assessment.status === "valid"
        ? { branch: facts.existing.assessment.record.branch, sha: facts.existing.assessment.record.sha }
        : null;
    if (existingCheckpoint !== null && deps.checkpoints !== undefined) {
      await deps.checkpoints.clear(deps.repositoryId, deps.ticketId);
      await safeNotify(notifier, {
        type: "checkpoint-invalidated",
        repositoryId: deps.repositoryId,
        ticketId: deps.ticketId,
        reasonCode: "base-drift",
        detail: plan.reason,
        runId,
        timestamp: clock.nowIso(),
      });
    }
    const reasons: readonly BlockReason[] = [{ code: branchBlockToBlockCode(plan.code), detail: plan.reason }];
    const saved =
      existingBase === null
        ? undefined
        : await saveCheckpoint("blocked", {
            base: existingBase,
            headSha: facts.existing?.tip ?? null,
            blockReasons: reasons,
          });
    return block({
      base: existingBase,
      head: facts.existing?.tip ?? null,
      published: "not-attempted",
      resumed: false,
      newCommits: 0,
      check: null,
      reasons,
      ...(saved === undefined ? {} : { checkpoint: saved }),
    });
  }

  // 6. Evaluate persisted checkpoint against current base SHA, remote head, and policy digest.
  const remoteHeadSha = plan.kind === "resume" ? plan.tip : null;
  const resumeDecision = evaluateCheckpointResume(existingCheckpoint, {
    repositoryId: deps.repositoryId,
    ticketId: deps.ticketId,
    baseBranch: plan.base.branch,
    baseSha: plan.base.sha,
    policyDigest,
    remoteHeadSha,
  });

  let resumedFromCheckpoint = false;
  if (resumeDecision.status === "invalidate") {
    attempt = resumeDecision.checkpoint.attempt + 1;
    if (deps.checkpoints !== undefined) {
      await deps.checkpoints.clear(deps.repositoryId, deps.ticketId);
    }
    await safeNotify(notifier, {
      type: "checkpoint-invalidated",
      repositoryId: deps.repositoryId,
      ticketId: deps.ticketId,
      reasonCode: resumeDecision.reasonCode,
      detail: resumeDecision.detail,
      runId,
      timestamp: clock.nowIso(),
    });
  } else if (resumeDecision.status === "resume") {
    attempt = resumeDecision.nextAttempt;
    resumedFromCheckpoint = resumeDecision.skipImplement || resumeDecision.skipVerify;
    await safeNotify(notifier, {
      type: "checkpoint-resumed",
      repositoryId: deps.repositoryId,
      ticketId: deps.ticketId,
      stage: resumeDecision.checkpoint.stage,
      attempt,
      skipImplement: resumeDecision.skipImplement,
      skipVerify: resumeDecision.skipVerify,
      runId,
      timestamp: clock.nowIso(),
    });

    // If checkpoint already holds a validated approval matching exact base, head, and policy, return it directly.
    if (
      deps.stopAfterVerify !== true &&
      resumeDecision.checkpoint.stage === "reviewed" &&
      resumeDecision.skipVerify &&
      resumeDecision.checkpoint.headSha !== null &&
      resumeDecision.checkpoint.reviewState?.approvedEvidence !== undefined
    ) {
      const approval = resumeDecision.checkpoint.reviewState.approvedEvidence;
      const approvalCheck = validateReviewApproval(approval, {
        baseBranch: plan.base.branch,
        baseSha: plan.base.sha,
        headSha: resumeDecision.checkpoint.headSha,
        policyDigest,
      });
      if (approvalCheck.valid) {
        const reviewState = resumeDecision.checkpoint.reviewState;
        const review: ReviewRecord = {
          status: "approved",
          fixCyclesRun: reviewState.fixCyclesRun,
          maxFixCycles: deps.config.maxFixCycles,
          maxReviewParseRetries: deps.config.maxReviewParseRetries,
          rounds: reviewState.rounds,
          remainingFindings: [],
        };
        const updated = await saveCheckpoint("reviewed", {
          base: plan.base,
          headSha: resumeDecision.checkpoint.headSha,
          round: reviewState.reviewRound,
          checkStatus: "passed",
          newCommits: resumeDecision.checkpoint.newCommits ?? 0,
          reviewState,
        });
        await safeNotify(notifier, {
          type: "approved",
          repositoryId: deps.repositoryId,
          ticketId: deps.ticketId,
          branch,
          baseBranch: plan.base.branch,
          baseSha: plan.base.sha,
          headSha: resumeDecision.checkpoint.headSha,
          fixCyclesRun: reviewState.fixCyclesRun,
          reviewerHarness: approval.reviewerHarness,
          reviewerModelId: approval.reviewerModelId,
          runId,
          timestamp: clock.nowIso(),
        });
        return {
          outcome: "approved",
          ticketId: deps.ticketId,
          displayId,
          issue: issueNumber,
          branch,
          base: plan.base,
          head: resumeDecision.checkpoint.headSha,
          resumed: plan.kind === "resume",
          resumedFromCheckpoint: true,
          newCommits: resumeDecision.checkpoint.newCommits ?? 0,
          fixCyclesRun: reviewState.fixCyclesRun,
          check: { status: "passed" },
          review,
          approval,
          checkpoint: updated,
          next: "pr-copy",
        };
      }
    }

    // Verified checkpoint matching exact base, policy, and remote head when stopping after verify: skip both implement and verify!
    if (
      deps.stopAfterVerify === true &&
      resumeDecision.skipVerify &&
      resumeDecision.skipImplement &&
      resumeDecision.checkpoint.headSha !== null
    ) {
      const updated = await saveCheckpoint("verified", {
        base: plan.base,
        headSha: resumeDecision.checkpoint.headSha,
        round: resumeDecision.checkpoint.round,
        checkStatus: "passed",
        newCommits: resumeDecision.checkpoint.newCommits ?? 0,
      });
      await safeNotify(notifier, {
        type: "ready-for-review",
        repositoryId: deps.repositoryId,
        ticketId: deps.ticketId,
        branch,
        headSha: resumeDecision.checkpoint.headSha,
        runId,
        timestamp: clock.nowIso(),
      });
      return {
        outcome: "ready-for-review",
        ticketId: deps.ticketId,
        displayId,
        issue: issueNumber,
        branch,
        base: plan.base,
        head: resumeDecision.checkpoint.headSha,
        resumed: plan.kind === "resume",
        resumedFromCheckpoint: true,
        newCommits: resumeDecision.checkpoint.newCommits ?? 0,
        checkpoint: updated,
        next: "independent-review",
      };
    }
  }

  const resumed = plan.kind === "resume";
  const defaultBranchName = snapshot.defaultBranch.status === "loaded" ? snapshot.defaultBranch.value.name : "main";
  let session: WorkSession | undefined;

  const preserveRecoveryBranchIfRejected = async (
    published: PublishResult,
    headSha: string,
    quarantineRef: string | undefined,
  ): Promise<string | undefined> => {
    let recoveryRef: string | undefined =
      published.status === "rejected" ? (published.quarantineRef ?? quarantineRef) : quarantineRef;
    if (published.status === "rejected" && deps.gitHost !== undefined) {
      const recoveryBranch = buildRecoveryBranchName(branch, published.code, runId);
      const saved = await deps.gitHost
        .saveRecoveryBranch({
          sourceBranch: branch,
          recoveryBranch,
          commitSha: headSha,
          defaultBranch: defaultBranchName,
        })
        .catch(() => ({ ok: false as const, detail: "recovery branch save failed" }));
      if (saved.ok) {
        recoveryRef = saved.recoveryRef;
      }
    }
    return recoveryRef;
  };

  try {
    // 7. Claim ticket & persist claimed checkpoint.
    const resumingIntoReviewOrFix =
      resumeDecision.status === "resume" &&
      resumeDecision.skipImplement &&
      resumeDecision.skipVerify &&
      resumeDecision.checkpoint.headSha !== null;

    if (!resumingIntoReviewOrFix) {
      await deps.writer.target.setStage(deps.ticketId, "implementing");
      await saveCheckpoint("claimed", {
        base: plan.base,
        headSha: plan.kind === "resume" ? plan.tip : null,
      });
    }
    await safeNotify(notifier, {
      type: "run-started",
      repositoryId: deps.repositoryId,
      ticketId: deps.ticketId,
      branch,
      runId,
      attempt,
      timestamp: clock.nowIso(),
    });

    // 8. Open workspace & run implementer + verify (unless skipped by verified/reviewed/fixed checkpoint).
    session = await deps.workspace.open(plan);

    let currentHead: string;
    let totalNewCommits: number;
    let lastCheck: CheckOutcome = { status: "passed" };
    let verifiedCheckpoint: CheckpointRecord;

    if (resumingIntoReviewOrFix) {
      const preState = await session.state();
      currentHead = preState.head;
      totalNewCommits = resumeDecision.checkpoint.newCommits ?? preState.newCommits;
      verifiedCheckpoint = resumeDecision.checkpoint;
    } else {
      let agent: AgentReport;
      let state;

      const canResumeImplemented =
        resumeDecision.status === "resume" &&
        resumeDecision.skipImplement &&
        resumeDecision.checkpoint.headSha !== null;

      if (canResumeImplemented) {
        const preState = await session.state();
        if (
          preState.head === resumeDecision.checkpoint.headSha &&
          preState.uncommitted.length === 0 &&
          preState.branchStatus === "ok"
        ) {
          agent = { kind: "answer", completed: true, blocked: null };
          state = preState;
        } else {
          resumedFromCheckpoint = false;
          const run = await session.runAgent({
            prompt: builtPrompt.prompt,
            assignment: implementAssignment,
            env: implementCredentials.env,
            limits: deps.agentLimits ?? implementAssignment.limits,
            mode: "implement",
          });
          agent = readAgentReport(implementAssignment.harness, run);
          state = await session.state();
        }
      } else {
        const run = await session.runAgent({
          prompt: builtPrompt.prompt,
          assignment: implementAssignment,
          env: implementCredentials.env,
          limits: deps.agentLimits ?? implementAssignment.limits,
          mode: "implement",
        });
        agent = readAgentReport(implementAssignment.harness, run);
        state = await session.state();
      }

      // Persist implemented checkpoint before verification so a crash during check does not lose work.
      if (agent.kind === "answer" && agent.completed && agent.blocked === null && state.branchStatus === "ok") {
        await saveCheckpoint("implemented", {
          base: plan.base,
          headSha: state.head,
          newCommits: state.newCommits,
          ...(state.quarantineRef === undefined ? {} : { recoveryRef: state.quarantineRef }),
        });
      }

      // 9. Run verification checks on a clean git-less copy (inside secret-free container when configured).
      let check: CheckOutcome;
      if (state.uncommitted.length > 0) {
        check = {
          status: "not-run",
          reason: "the agent left uncommitted changes, so the branch is not its finished work and was not checked",
        };
      } else if (state.branchStatus !== "ok") {
        check = {
          status: "not-run",
          reason: `the agent left the branch in state "${state.branchStatus}", so the branch was not checked`,
        };
      } else {
        check = await session.runCheck();
      }

      const verdict = classifyImplementation({ agent, branch: state, check });

      // 10. Publish non-force (preserving partial commits on the issue branch or safe recovery ref).
      const published = await session.publish();
      const reasons: BlockReason[] = [...(verdict.outcome === "blocked" ? verdict.reasons : [])];
      if (published.status === "rejected" && !reasons.some((existing) => existing.code === published.code)) {
        reasons.push({ code: published.code, detail: published.detail });
      }

      const recoveryRef = await preserveRecoveryBranchIfRejected(published, state.head, state.quarantineRef);

      if (reasons.length > 0) {
        const blockedCheckpoint = await saveCheckpoint("blocked", {
          base: plan.base,
          headSha: state.head,
          checkStatus: check.status,
          newCommits: state.newCommits,
          ...(recoveryRef === undefined ? {} : { recoveryRef }),
          blockReasons: reasons,
        });

        return await block({
          base: plan.base,
          head: state.head,
          published: published.status,
          resumed,
          newCommits: state.newCommits,
          check,
          reasons,
          ...(recoveryRef === undefined ? {} : { recoveryRef }),
          checkpoint: blockedCheckpoint,
        });
      }

      currentHead = state.head;
      totalNewCommits = state.newCommits;
      lastCheck = check;

      verifiedCheckpoint = await saveCheckpoint("verified", {
        base: plan.base,
        headSha: currentHead,
        checkStatus: "passed",
        newCommits: totalNewCommits,
      });

      await safeNotify(notifier, {
        type: "ready-for-review",
        repositoryId: deps.repositoryId,
        ticketId: deps.ticketId,
        branch,
        headSha: currentHead,
        runId,
        timestamp: clock.nowIso(),
      });
    }

    if (deps.stopAfterVerify === true) {
      return {
        outcome: "ready-for-review",
        ticketId: deps.ticketId,
        displayId,
        issue: issueNumber,
        branch,
        base: plan.base,
        head: currentHead,
        resumed,
        resumedFromCheckpoint,
        newCommits: totalNewCommits,
        checkpoint: verifiedCheckpoint,
        next: "independent-review",
      };
    }

    // 11. Independent Review & Bounded Fix Loop.
    if (reviewAssignment === undefined || fixAssignment === undefined) {
      throw new Error("missing review or fix assignment after preflight");
    }

    const maxFixCycles = deps.config.maxFixCycles;
    const maxReviewParseRetries = deps.config.maxReviewParseRetries;
    const reviewStructuredMode = deps.config.registry.harnesses[reviewAssignment.harness].structuredOutput;
    const reviewOutputSchema =
      reviewStructuredMode === "native-json-schema" ? REVIEW_VERDICT_JSON_SCHEMA : undefined;

    // Restore review state when resuming from a reviewed/fixed checkpoint.
    const restoredReviewState =
      resumeDecision.status === "resume" ? resumeDecision.checkpoint.reviewState : undefined;

    let fixCyclesRun = restoredReviewState?.fixCyclesRun ?? 0;
    let outstandingFindings: readonly ReviewFinding[] = restoredReviewState?.outstandingFindings ?? [];
    const allFindingIds = new Set<string>(restoredReviewState?.allFindingIds ?? []);
    const rounds: ReviewRoundRecord[] = [...(restoredReviewState?.rounds ?? [])];
    let lastFixResponse: string | undefined = restoredReviewState?.lastFixResponse;
    let pendingFixFromCheckpoint =
      resumeDecision.status === "resume" &&
      resumeDecision.checkpoint.stage === "reviewed" &&
      outstandingFindings.length > 0;

    const currentReviewState = (approvedEvidence?: ApprovedReviewEvidence): ReviewCheckpointState => ({
      reviewRound: rounds.length,
      fixCyclesRun,
      outstandingFindings,
      allFindingIds: [...allFindingIds],
      rounds,
      ...(lastFixResponse === undefined ? {} : { lastFixResponse }),
      ...(approvedEvidence === undefined ? {} : { approvedEvidence }),
    });

    const buildBlockedReviewRecord = (): ReviewRecord => ({
      status: "blocked",
      fixCyclesRun,
      maxFixCycles,
      maxReviewParseRetries,
      rounds,
      remainingFindings: outstandingFindings,
    });

    const parkReviewBlock = async (
      reasons: readonly BlockReason[],
      published: PublishResult["status"] | "not-attempted" = "up-to-date",
      recoveryRef?: string,
    ): Promise<BlockedResult> => {
      const reviewRecord = buildBlockedReviewRecord();
      const blockedCheckpoint = await saveCheckpoint("blocked", {
        base: plan.base,
        headSha: currentHead,
        round: rounds.length,
        checkStatus: lastCheck.status,
        newCommits: totalNewCommits,
        ...(recoveryRef === undefined ? {} : { recoveryRef }),
        blockReasons: reasons,
        reviewState: currentReviewState(),
      });
      return block({
        base: plan.base,
        head: currentHead,
        published,
        resumed,
        newCommits: totalNewCommits,
        check: lastCheck,
        reasons,
        ...(recoveryRef === undefined ? {} : { recoveryRef }),
        review: reviewRecord,
        remainingFindings: outstandingFindings,
        checkpoint: blockedCheckpoint,
      });
    };

    const checkForBaseDrift = async (context: string): Promise<BlockReason | null> => {
      const liveBaseTip = await session?.checkBaseTip();
      if (liveBaseTip !== null && liveBaseTip !== undefined && liveBaseTip !== plan.base.sha) {
        return {
          code: "base-drift",
          detail: `base branch "${plan.base.branch}" moved from ${shortSha(plan.base.sha)} to ${shortSha(liveBaseTip)} ${context}; prior review cannot be approved`,
        };
      }
      return null;
    };

    // Main bounded loop: round 1..maxFixCycles+1 (ensuring final fix cycle is ALWAYS verified and re-reviewed, never allowing maxFixCycles+1 fixes).
    const maxLoopIterations = maxFixCycles + 2;
    for (let iteration = 0; iteration < maxLoopIterations; iteration += 1) {
      if (!pendingFixFromCheckpoint) {
        const preReviewDrift = await checkForBaseDrift("before independent review");
        if (preReviewDrift !== null) {
          return await parkReviewBlock([preReviewDrift]);
        }

        const round = fixCyclesRun + 1;
        const stage = round === 1 ? "review" : `re-review-${String(round - 1)}`;
        await deps.writer.target.setStage(deps.ticketId, "reviewing");

        const diff = await session.diffAgainstBase();
        const builtReview = buildReviewPrompt({
          round,
          ticket: promptTicket,
          branch,
          diff,
          checkCommand: deps.prompt.checkCommand,
          check: lastCheck,
          ...(deps.prompt.repoInstructions === undefined ? {} : { repoInstructions: deps.prompt.repoInstructions }),
          structuredOutputMode: reviewStructuredMode,
          priorFindings: outstandingFindings,
          ...(lastFixResponse === undefined ? {} : { fixResponse: lastFixResponse }),
        });
        if (!builtReview.ok) {
          return await parkReviewBlock([{ code: "review-error", detail: builtReview.reason }]);
        }

        // Independent malformed-output retry loop (does NOT consume fix budget or overwrite prior findings).
        let reconciled: ReconciledReviewVerdict | undefined;
        let parseAttempts = 0;
        let lastParseError = "reviewer produced malformed output";

        for (let parseAttempt = 0; parseAttempt <= maxReviewParseRetries; parseAttempt += 1) {
          parseAttempts = parseAttempt + 1;
          const reviewOutcome = await session.runReview({
            prompt: builtReview.prompt,
            assignment: reviewAssignment,
            env: reviewCredentials,
            limits: deps.reviewLimits ?? reviewAssignment.limits,
            mode: "review",
            ...(reviewOutputSchema === undefined ? {} : { outputSchema: reviewOutputSchema }),
            structuredOutputMode: reviewStructuredMode,
          });

          // Fail-closed branch/working-tree mutation check (never retry a rogue mutating reviewer).
          if (reviewOutcome.mutated) {
            rounds.push({
              round,
              stage,
              baseSha: plan.base.sha,
              headSha: currentHead,
              reviewerHarness: reviewAssignment.harness,
              reviewerModelId: reviewAssignment.modelId,
              parseAttempts,
              verdict: null,
              accountingIssues: [],
              outstandingCount: outstandingFindings.length,
            });
            return await parkReviewBlock([
              {
                code: "reviewer-mutated-branch",
                detail:
                  reviewOutcome.mutationDetail ??
                  `independent reviewer attempted to mutate read-only checkout (${reviewOutcome.mutatedFiles.join(", ")})`,
              },
            ]);
          }

          const rawRun = reviewOutcome.run;
          if (rawRun.sandboxFailed === true) {
            return await parkReviewBlock([
              { code: "sandbox-failure", detail: rawRun.error ?? "review sandbox failed" },
            ]);
          }
          if (rawRun.timedOut) {
            return await parkReviewBlock([
              { code: "budget-exhausted", detail: `independent reviewer timed out on ${stage}` },
            ]);
          }

          const final = finalResult(reviewAssignment.harness, rawRun.lines);
          if (final?.kind === "error") {
            const code: BlockCode = BUDGET_ERROR_RE.test(final.text) ? "budget-exhausted" : "review-error";
            return await parkReviewBlock([{ code, detail: `independent reviewer error on ${stage}: ${final.text}` }]);
          }
          if (final === undefined) {
            lastParseError = rawRun.error ?? `no ${reviewAssignment.harness} result could be read on ${stage}`;
            continue;
          }

          const parsed = parseReviewVerdict({
            structuredOutput: final.structuredOutput,
            text: final.text,
          });
          if (!parsed.ok) {
            lastParseError = parsed.reason;
            continue;
          }

          reconciled = reconcileReviewVerdict({
            parsed: parsed.verdict,
            priorOutstanding: outstandingFindings,
            knownFindingIds: allFindingIds,
          });
          break;
        }

        if (reconciled === undefined) {
          // Malformed retries exhausted: record null verdict while PRESERVING prior outstandingFindings!
          rounds.push({
            round,
            stage,
            baseSha: plan.base.sha,
            headSha: currentHead,
            reviewerHarness: reviewAssignment.harness,
            reviewerModelId: reviewAssignment.modelId,
            parseAttempts,
            verdict: null,
            accountingIssues: [],
            outstandingCount: outstandingFindings.length,
          });
          return await parkReviewBlock([
            {
              code: "review-malformed",
              detail: `independent reviewer produced malformed output across ${String(parseAttempts)} attempt(s) on ${stage}: ${lastParseError}`,
            },
          ]);
        }

        outstandingFindings = reconciled.outstandingFindings;
        for (const f of reconciled.findings) {
          allFindingIds.add(f.id);
        }

        rounds.push({
          round,
          stage,
          baseSha: plan.base.sha,
          headSha: currentHead,
          reviewerHarness: reviewAssignment.harness,
          reviewerModelId: reviewAssignment.modelId,
          parseAttempts,
          verdict: reconciled,
          accountingIssues: reconciled.accountingIssues,
          outstandingCount: outstandingFindings.length,
        });

        if (reconciled.approved) {
          // Final base-drift guard before sealing approval!
          const postReviewDrift = await checkForBaseDrift("during independent review");
          if (postReviewDrift !== null) {
            return await parkReviewBlock([postReviewDrift]);
          }

          const approval: ApprovedReviewEvidence = {
            repositoryId: deps.repositoryId,
            ticketId: deps.ticketId,
            branch,
            baseBranch: plan.base.branch,
            baseSha: plan.base.sha,
            headSha: currentHead,
            policyDigest,
            reviewerHarness: reviewAssignment.harness,
            reviewerModelId: reviewAssignment.modelId,
            reviewerUnderlyingModel: canonicalUnderlyingModel(
              reviewAssignment.modelId,
              reviewAssignment.underlyingModel,
            ),
            implementerHarness: implementAssignment.harness,
            implementerModelId: implementAssignment.modelId,
            implementerUnderlyingModel: canonicalUnderlyingModel(
              implementAssignment.modelId,
              implementAssignment.underlyingModel,
            ),
            distinctReviewerVerified:
              canonicalUnderlyingModel(reviewAssignment.modelId, reviewAssignment.underlyingModel) !==
                canonicalUnderlyingModel(implementAssignment.modelId, implementAssignment.underlyingModel) &&
              canonicalUnderlyingModel(reviewAssignment.modelId, reviewAssignment.underlyingModel) !==
                canonicalUnderlyingModel(fixAssignment.modelId, fixAssignment.underlyingModel),
            approvedRound: round,
            fixCyclesRun,
            approvedAt: clock.nowIso(),
          };

          const validation = validateReviewApproval(approval, {
            baseBranch: plan.base.branch,
            baseSha: plan.base.sha,
            headSha: currentHead,
            policyDigest,
          });
          if (!validation.valid) {
            return await parkReviewBlock([
              {
                code: validation.reasonCode === "base-drift" ? "base-drift" : "review-error",
                detail: validation.detail,
              },
            ]);
          }

          const reviewRecord: ReviewRecord = {
            status: "approved",
            fixCyclesRun,
            maxFixCycles,
            maxReviewParseRetries,
            rounds,
            remainingFindings: [],
          };

          const approvedCheckpoint = await saveCheckpoint("reviewed", {
            base: plan.base,
            headSha: currentHead,
            round,
            checkStatus: "passed",
            newCommits: totalNewCommits,
            reviewState: currentReviewState(approval),
          });

          await safeNotify(notifier, {
            type: "approved",
            repositoryId: deps.repositoryId,
            ticketId: deps.ticketId,
            branch,
            baseBranch: plan.base.branch,
            baseSha: plan.base.sha,
            headSha: currentHead,
            fixCyclesRun,
            reviewerHarness: reviewAssignment.harness,
            reviewerModelId: reviewAssignment.modelId,
            runId,
            timestamp: clock.nowIso(),
          });

          return {
            outcome: "approved",
            ticketId: deps.ticketId,
            displayId,
            issue: issueNumber,
            branch,
            base: plan.base,
            head: currentHead,
            resumed,
            resumedFromCheckpoint,
            newCommits: totalNewCommits,
            fixCyclesRun,
            check: lastCheck,
            review: reviewRecord,
            approval,
            checkpoint: approvedCheckpoint,
            next: "pr-copy",
          };
        }

        // Persist reviewed checkpoint before entering the fix cycle (crash-resilient!).
        await saveCheckpoint("reviewed", {
          base: plan.base,
          headSha: currentHead,
          round,
          checkStatus: lastCheck.status,
          newCommits: totalNewCommits,
          reviewState: currentReviewState(),
        });
      }

      pendingFixFromCheckpoint = false;

      // Exhaustion check: after final fix cycle has been verified and re-reviewed, NEVER run another fix.
      if (fixCyclesRun >= maxFixCycles) {
        const remainingIds = outstandingFindings.map((f) => f.id).join(", ");
        const latestIssues = rounds.at(-1)?.accountingIssues ?? [];
        const accountingNote =
          latestIssues.length > 0
            ? ` (accounting violations: ${latestIssues.map((i) => `${i.code}:${i.findingId}`).join(", ")})`
            : "";
        return await parkReviewBlock([
          {
            code: "review-exhausted",
            detail: `review did not approve after ${String(fixCyclesRun)} / ${String(maxFixCycles)} fix cycle(s); remaining findings: ${remainingIds || "(accounting violation)"}${accountingNote}`,
          },
        ]);
      }

      // Fail-closed when approval was blocked purely by a protocol/accounting violation (e.g. unknown-prior-id) with zero actionable findings.
      if (outstandingFindings.length === 0) {
        const issuesSummary = (rounds.at(-1)?.accountingIssues ?? [])
          .map((i) => `${i.code} (${i.findingId}): ${i.detail}`)
          .join("; ");
        return await parkReviewBlock([
          {
            code: "review-error",
            detail:
              issuesSummary !== ""
                ? `independent review blocked approval due to finding-accounting violation(s) with no actionable findings to fix: ${issuesSummary}`
                : "independent reviewer requested changes without reporting any actionable findings",
          },
        ]);
      }

      // Run Fix Cycle `cycle = fixCyclesRun + 1`.
      const cycle = fixCyclesRun + 1;
      await deps.writer.target.setStage(deps.ticketId, "fixing");

      const expectedFindingIds = outstandingFindings.map((f) => f.id);
      const builtFix = buildFixPrompt({
        cycle,
        maxFixCycles,
        ticket: promptTicket,
        skills: deps.prompt.skills,
        branch,
        baseBranch: plan.base.branch,
        checkCommand: deps.prompt.checkCommand,
        findings: outstandingFindings,
        ...(deps.prompt.repoInstructions === undefined ? {} : { repoInstructions: deps.prompt.repoInstructions }),
      });
      if (!builtFix.ok) {
        return await parkReviewBlock([{ code: "review-error", detail: builtFix.reason }]);
      }

      const headShaBeforeFix = currentHead;
      const fixRun = await session.runAgent({
        prompt: builtFix.prompt,
        assignment: fixAssignment,
        env: fixCredentials,
        limits: deps.fixLimits ?? fixAssignment.limits,
        mode: "fix",
      });

      const fixAgent = readAgentReport(fixAssignment.harness, fixRun);
      const fixResponseText = readAgentAnswerText(fixAssignment.harness, fixRun);
      const fixState = await session.state();

      // Persist pre-verify fixed checkpoint so a crash during verification preserves fix commits & review history.
      if (fixAgent.kind === "answer" && fixAgent.completed && fixAgent.blocked === null && fixState.branchStatus === "ok") {
        await saveCheckpoint("fixed", {
          base: plan.base,
          headSha: fixState.head,
          round: cycle,
          newCommits: fixState.newCommits,
          ...(fixState.quarantineRef === undefined ? {} : { recoveryRef: fixState.quarantineRef }),
          reviewState: {
            ...currentReviewState(),
            fixCyclesRun: cycle,
            lastFixResponse: fixResponseText,
          },
        });
      }

      // ALWAYS re-run verification checks in the clean secret-free container after every fix!
      let fixCheck: CheckOutcome;
      if (fixState.uncommitted.length > 0) {
        fixCheck = {
          status: "not-run",
          reason: `the fix agent left uncommitted changes in cycle ${String(cycle)}, so the branch was not checked`,
        };
      } else if (fixState.branchStatus !== "ok") {
        fixCheck = {
          status: "not-run",
          reason: `the fix agent left the branch in state "${fixState.branchStatus}" in cycle ${String(cycle)}, so the branch was not checked`,
        };
      } else {
        fixCheck = await session.runCheck();
      }

      const fixVerdict = classifyImplementation({ agent: fixAgent, branch: fixState, check: fixCheck });
      const fixPublished = await session.publish();
      const fixReasons: BlockReason[] = [...(fixVerdict.outcome === "blocked" ? fixVerdict.reasons : [])];
      if (fixPublished.status === "rejected" && !fixReasons.some((existing) => existing.code === fixPublished.code)) {
        fixReasons.push({ code: fixPublished.code, detail: fixPublished.detail });
      }

      const fixRecord: FixCycleRecord = {
        cycle,
        fixerHarness: fixAssignment.harness,
        fixerModelId: fixAssignment.modelId,
        addressedFindingIds: extractAddressedFindingIds(fixResponseText, expectedFindingIds),
        fixResponse: fixResponseText,
        headShaBefore: headShaBeforeFix,
        headShaAfter: fixState.head,
        newCommits: fixState.newCommits,
        check: fixCheck,
      };

      const lastRound = rounds.at(-1);
      if (lastRound !== undefined) {
        rounds[rounds.length - 1] = { ...lastRound, fixCycle: fixRecord };
      }

      currentHead = fixState.head;
      totalNewCommits = fixState.newCommits;
      lastCheck = fixCheck;
      lastFixResponse = fixResponseText;
      fixCyclesRun = cycle;

      if (fixReasons.length > 0) {
        const recoveryRef = await preserveRecoveryBranchIfRejected(
          fixPublished,
          fixState.head,
          fixState.quarantineRef,
        );
        return await parkReviewBlock(fixReasons, fixPublished.status, recoveryRef);
      }

      // Persist verified fixed checkpoint before looping into the re-review (including final re-review after maxFixCycles!).
      await saveCheckpoint("fixed", {
        base: plan.base,
        headSha: currentHead,
        round: cycle,
        checkStatus: "passed",
        newCommits: totalNewCommits,
        reviewState: currentReviewState(),
      });
    }

    return await parkReviewBlock([
      {
        code: "review-exhausted",
        detail: `review loop reached maximum iterations after ${String(fixCyclesRun)} / ${String(maxFixCycles)} fix cycle(s)`,
      },
    ]);
  } catch (error) {
    const reasons: readonly BlockReason[] = [{ code: "orchestrator-error", detail: errorMessage(error) }];
    const head = checkpointToSave?.headSha ?? (plan.kind === "resume" ? plan.tip : null);
    const preservedStage: CheckpointStage =
      checkpointToSave?.stage === "implemented" ||
      checkpointToSave?.stage === "reviewed" ||
      checkpointToSave?.stage === "fixed"
        ? checkpointToSave.stage
        : "blocked";
    let savedOnCatch: CheckpointRecord | undefined = checkpointToSave;
    try {
      savedOnCatch = await saveCheckpoint(preservedStage, {
        base: plan.base,
        headSha: head,
        ...(checkpointToSave?.round === undefined ? {} : { round: checkpointToSave.round }),
        ...(checkpointToSave?.newCommits === undefined ? {} : { newCommits: checkpointToSave.newCommits }),
        ...(checkpointToSave?.reviewState === undefined ? {} : { reviewState: checkpointToSave.reviewState }),
        blockReasons: reasons,
      });
    } catch {
      // Best-effort checkpoint update on crash.
    }
    return await block({
      base: plan.base,
      head,
      published: "not-attempted",
      resumed,
      newCommits: checkpointToSave?.newCommits ?? 0,
      check: null,
      reasons,
      ...(checkpointToSave?.reviewState === undefined
        ? {}
        : { remainingFindings: checkpointToSave.reviewState.outstandingFindings }),
      ...(savedOnCatch === undefined ? {} : { checkpoint: savedOnCatch }),
    });
  } finally {
    await session?.close().catch(() => undefined);
  }
};

/** Alias matching reference naming (`implementIssue`) for single-ticket implementation. */
export const implementIssue = runTicket;
