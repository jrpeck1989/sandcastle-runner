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
import { fixCyclesForScope, rolesForEngineerScope, type EngineerRoleScope } from "./action-stages.ts";
import { errorMessage } from "./bounded-sandbox.ts";
import type { CheckOutcome } from "./check-outcome.ts";
import {
  CHECKPOINT_SCHEMA_VERSION,
  computePolicyDigest,
  evaluateCheckpointResume,
  type CheckpointRecord,
  type CheckpointStage,
  type CheckpointStore,
  type PrCopyCheckpointState,
  type PublicationCheckpointState,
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
import { formatTicketId, isValidTicketId, type TicketId } from "./dependency-graph.ts";
import {
  buildRecoveryBranchName,
  noopNotifier,
  systemClock,
  type Clock,
  type GitHost,
  type GitHostCheckReporter,
  type GitHostPublisher,
  type Notifier,
  type PublishedPullRequest,
  type ReportedCheckRun,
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
import { getPrWriterRules, type PinnedSkills } from "./pinned-skills.ts";
import {
  buildPrWriterPrompt,
  finalizeLlmPrCopy,
  generateDeterministicPrCopy,
  parsePrWriterOutput,
  PR_COPY_JSON_SCHEMA,
  validateMakeAPrBody,
  type DeterministicPrCopyInput,
  type GeneratedPrCopy,
} from "./pr-copywriter.ts";
import { runPreflight, type PreflightReport, type ProbeFn } from "./preflight.ts";
import { shortSha } from "./primitives.ts";
import { finalResult } from "./provider-result.ts";
import type { PublishResult } from "./publish-plan.ts";
import {
  publishApprovedPullRequest,
  reportIndependentReviewCheck,
  type ReportCheckRefusalCode,
} from "./publish-report.ts";
import { branchForTicket } from "./pull-evidence.ts";
import { previewQueue } from "./queue-preview.ts";
import { collectRedactableValues, sanitise } from "./redaction.ts";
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
  /** Narrow Publish authority port (Contents + PR + Issues; never Checks write). Overrides `gitHost.publisher`. */
  readonly publisher?: GitHostPublisher;
  /** Narrow Report authority port (Checks-write-only + PR read). Overrides `gitHost.checkReporter`. */
  readonly checkReporter?: GitHostCheckReporter;
  readonly checkpoints?: CheckpointStore;
  readonly notifier?: Notifier;
  readonly clock?: Clock;
  readonly runId?: string;
  readonly config: ResolvedRunnerConfig;
  readonly queuePolicy?: QueuePolicy;
  /** Optional explicit base branch override for lightweight PR stacking. */
  readonly baseOverride?: BaseRef;
  /** Replaces queue-preview selection, e.g. to resume a ticket that already has an open PR. */
  readonly selectTicket?: TicketSelector;
  /** Replaces `config.maxFixCycles` for this run, e.g. for a formal change request. */
  readonly fixBudget?: FixBudget;
  readonly preflight: RunTicketPreflightInput;
  readonly prompt: RunTicketPromptConfig;
  readonly agentLimits?: ExecutionLimits;
  readonly reviewLimits?: ExecutionLimits;
  readonly fixLimits?: ExecutionLimits;
  readonly prWriterLimits?: ExecutionLimits;
  /** Fallback policy when optional LLM `pr-writer` fails transiently (default `"deterministic"`). Checkout mutation always fails closed. */
  readonly prWriterFallback?: "deterministic" | "fail-closed";
  /** Optional Engineer role scope for provider-separated workflows (`all`, `implement`, `review`, `fix`, `pr-writer`). */
  readonly roleScope?: EngineerRoleScope;
  /** When true, stops after verification and returns `ready-for-review` without running review/fix. */
  readonly stopAfterVerify?: boolean;
  /** When true, stops after independent review approval and returns `approved` without running pr-copy/publish/report. */
  readonly stopAfterReview?: boolean;
  /** When true, runs pr-copy after approval (saving `checkpoint.prCopyState`) and returns `approved` before publishing. */
  readonly stopAfterPrCopy?: boolean;
  /**
   * Set when no identity able to write GitHub Checks takes part, as in a local
   * run. The published PR is then the end of the run: the ticket moves to
   * `awaiting-human` instead of waiting for a separate Report stage. Nothing
   * downstream treats the missing check as an approval.
   */
  readonly withoutIndependentCheck?: boolean;
  /** Override independent review check name (defaults to `policy.approval.checkName`). */
  readonly approvalCheckName?: string;
  /** Additional secret values to redact from tracker comments, PR bodies, and diagnostics. */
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
  readonly branch: string;
  readonly base: BaseRef;
  readonly head: string;
  readonly resumed: boolean;
  readonly resumedFromCheckpoint: boolean;
  readonly newCommits: number;
  readonly check?: CheckOutcome;
  readonly review?: ReviewRecord;
  readonly checkpoint?: CheckpointRecord;
  readonly next: "independent-review";
}

export interface NeedsFixResult {
  readonly outcome: "needs-fix";
  readonly ticketId: TicketId;
  readonly displayId: string;
  readonly branch: string;
  readonly base: BaseRef;
  readonly head: string;
  readonly resumed: boolean;
  readonly resumedFromCheckpoint: boolean;
  readonly newCommits: number;
  readonly fixCyclesRun: number;
  readonly check: CheckOutcome;
  readonly review: ReviewRecord;
  readonly remainingFindings: readonly ReviewFinding[];
  readonly checkpoint?: CheckpointRecord;
  readonly next: "fix";
}

export interface ApprovedResult {
  readonly outcome: "approved";
  readonly ticketId: TicketId;
  readonly displayId: string;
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
  /** Set when the run stopped after pr-copy (`stopAfterPrCopy`). */
  readonly prCopy?: GeneratedPrCopy;
  readonly next: "pr-copy" | "publish";
}

export type CheckReportOutcome =
  | { readonly status: "reported"; readonly checkRun: ReportedCheckRun; readonly externalId: string; readonly checkName: string }
  | { readonly status: "failed"; readonly code: ReportCheckRefusalCode; readonly detail: string }
  | { readonly status: "skipped"; readonly reason: string };

export interface PublishedResult {
  readonly outcome: "published";
  readonly ticketId: TicketId;
  readonly displayId: string;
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
  readonly prCopy: GeneratedPrCopy;
  readonly pull: PublishedPullRequest;
  readonly publishAction: "created" | "updated" | "reused";
  readonly autoMerge: false;
  readonly checkReport: CheckReportOutcome;
  readonly stageUpdated: boolean;
  readonly stageUpdateError?: string;
  readonly pullLinkWarning?: string;
  readonly checkpoint?: CheckpointRecord;
  readonly next: "human-review" | "retry-report";
}

export type RunTicketResult = RefusedResult | BlockedResult | ReadyResult | NeedsFixResult | ApprovedResult | PublishedResult;

/**
 * True when the run worked but the independent reviewer still wanted changes.
 * That is a decision, not a fault: retrying would only review the same commit again.
 */
export const isReviewRejection = (result: RunTicketResult): boolean =>
  result.outcome === "blocked" &&
  result.reasons.length > 0 &&
  result.reasons.every((reason) => reason.code === "review-exhausted" || reason.code === "change-request-exhausted");

export type TicketSelection =
  | { readonly ok: true; readonly ticket: TrackedTicket; readonly base: BaseRef }
  | { readonly ok: false; readonly reason: string };

export type TicketSelector = (snapshot: QueueSnapshot, ticketId: TicketId, baseOverride?: BaseRef) => TicketSelection;

export interface FixBudget {
  readonly maxFixCycles: number;
  /** Cycles already spent, counted even when the checkpoint that recorded them is gone. */
  readonly alreadyRun: number;
  readonly exhaustedCode: BlockCode;
  /** Added to the handover when the budget runs out. */
  readonly exhaustedAdvice: string;
}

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
  const selectTicket = deps.selectTicket ?? selectForImplementation;
  const roleScope: EngineerRoleScope = deps.roleScope ?? "all";
  const effectiveStopAfterVerify = deps.stopAfterVerify === true || roleScope === "implement";
  const effectivePublisher = deps.publisher ?? deps.gitHost?.publisher;
  const effectiveCheckReporter = deps.checkReporter ?? deps.gitHost?.checkReporter;
  const stopsBeforePrCopy =
    effectiveStopAfterVerify ||
    deps.stopAfterReview === true ||
    roleScope === "fix" ||
    (roleScope === "review" && (deps.config.prCopyMode === "llm" || deps.stopAfterPrCopy !== true));
  const activePublisher: GitHostPublisher | undefined =
    !stopsBeforePrCopy && deps.stopAfterPrCopy !== true ? effectivePublisher : undefined;
  const runsPrCopy = activePublisher !== undefined || (!stopsBeforePrCopy && deps.stopAfterPrCopy === true);
  const approvalCheckName = deps.approvalCheckName ?? policy.approval.checkName;
  const skippedCheckReport: CheckReportOutcome = {
    status: "skipped",
    reason:
      deps.withoutIndependentCheck === true
        ? `this run has no GitHub App identity, so it did not write the "${approvalCheckName}" check`
        : "no check reporter configured for this boundary",
  };
  const secrets = collectRedactableValues({
    hostEnv: deps.preflight.hostEnv,
    ...(deps.secrets === undefined ? {} : { extraSecrets: deps.secrets }),
  });
  const policyDigest = computePolicyDigest({
    config: deps.config,
    checkCommand: deps.prompt.checkCommand,
    skillsCommit: deps.prompt.skills.commit,
  });

  let displayId = formatTicketId(deps.ticketId);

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

  type AwaitingHumanOutcome = {
    readonly stageUpdated: boolean;
    readonly stageUpdateError?: string;
    readonly pullLinkWarning?: string;
  };

  /**
   * Moves the ticket to `awaiting-human` and idempotently links the published PR
   * URL onto trackers that require explicit linking (such as Linear). A transient
   * link failure emits a redacted warning while preserving `awaiting-human`.
   */
  const moveToAwaitingHuman = async (
    pull: PublishedPullRequest,
    redactValues: readonly string[],
  ): Promise<AwaitingHumanOutcome> => {
    const stageErr = await attemptWrite(() => deps.writer.target.setStage(deps.ticketId, "awaiting-human"));
    if (stageErr !== null) {
      return { stageUpdated: false, stageUpdateError: stageErr };
    }
    try {
      await deps.writer.target.linkPullRequest(deps.ticketId, { url: pull.url, title: pull.title });
      return { stageUpdated: true };
    } catch (error) {
      return {
        stageUpdated: true,
        pullLinkWarning: sanitise(
          `could not attach pull request ${pull.url} to ${displayId}: ${errorMessage(error)}`,
          redactValues,
          1_000,
        ),
      };
    }
  };

  // 0. Fast-path checkpoint resume for post-approval stages (`pr-copied`, `published`, `reported`):
  // retries only missing publication or check-reporting steps with ZERO model/preflight spend and ZERO duplicate PRs.
  const savedCheckpoint =
    deps.checkpoints === undefined ? null : await deps.checkpoints.load(deps.repositoryId, deps.ticketId);
  // A checkpoint for another branch, such as an old numeric-only one, is not progress on this ticket's branch.
  const preloadedCheckpoint =
    savedCheckpoint?.branch === branchForTicket(deps.ticketId, policy.branchPrefix) ? savedCheckpoint : null;
  if (
    activePublisher !== undefined &&
    preloadedCheckpoint !== null &&
    (preloadedCheckpoint.stage === "pr-copied" ||
      preloadedCheckpoint.stage === "published" ||
      preloadedCheckpoint.stage === "reported") &&
    preloadedCheckpoint.headSha !== null &&
    preloadedCheckpoint.reviewState?.approvedEvidence !== undefined &&
    preloadedCheckpoint.prCopyState !== undefined
  ) {
    if (isValidTicketId(deps.ticketId)) {
      const quickSnapshot = await deps.tracker.readQueueSnapshot({ explicitTicketId: deps.ticketId, policy });
      const quickTicket = quickSnapshot.tickets.find((candidate) => candidate.id === deps.ticketId);
      if (quickTicket !== undefined) displayId = quickTicket.displayId;

      const liveDefaultBase =
        quickSnapshot.defaultBranch.status === "loaded"
          ? { branch: quickSnapshot.defaultBranch.value.name, sha: quickSnapshot.defaultBranch.value.sha }
          : null;
      const expectedBase: BaseRef =
        deps.baseOverride ??
        (liveDefaultBase !== null && liveDefaultBase.branch === preloadedCheckpoint.baseBranch
          ? liveDefaultBase
          : { branch: preloadedCheckpoint.baseBranch, sha: preloadedCheckpoint.baseSha });

      const quickFacts = await deps.workspace.inspect(deps.ticketId, expectedBase);
      const effectiveBase: BaseRef = {
        branch: expectedBase.branch,
        sha: quickFacts.baseTip ?? expectedBase.sha,
      };
      const remoteHeadSha = quickFacts.existing?.tip ?? null;
      const fastResume = evaluateCheckpointResume(preloadedCheckpoint, {
        repositoryId: deps.repositoryId,
        ticketId: deps.ticketId,
        baseBranch: effectiveBase.branch,
        baseSha: effectiveBase.sha,
        policyDigest,
        remoteHeadSha,
      });

      const approval = preloadedCheckpoint.reviewState.approvedEvidence;
      const approvalValid =
        fastResume.status === "resume"
          ? validateReviewApproval(approval, {
              baseBranch: effectiveBase.branch,
              baseSha: effectiveBase.sha,
              headSha: preloadedCheckpoint.headSha,
              policyDigest,
            })
          : { valid: false as const, reasonCode: "base-drift" as const, detail: "checkpoint invalidated" };

      if (fastResume.status === "resume" && approvalValid.valid) {
        const resumeAttempt = fastResume.nextAttempt;
        await safeNotify(notifier, {
          type: "checkpoint-resumed",
          repositoryId: deps.repositoryId,
          ticketId: deps.ticketId,
          stage: preloadedCheckpoint.stage,
          attempt: resumeAttempt,
          skipImplement: true,
          skipVerify: true,
          runId,
          timestamp: clock.nowIso(),
        });

        const prCopyState = preloadedCheckpoint.prCopyState;
        const prCopy: GeneratedPrCopy = {
          title: prCopyState.title,
          body: prCopyState.body,
          mode: prCopyState.mode,
          reviewRecordIncluded: prCopyState.reviewRecordIncluded,
          bodyDigest: prCopyState.bodyDigest,
          warnings: prCopyState.warnings ?? [],
          neutralisedClosingKeywords: prCopyState.neutralisedClosingKeywords ?? [],
        };
        const reviewRecord: ReviewRecord = {
          status: "approved",
          fixCyclesRun: preloadedCheckpoint.reviewState.fixCyclesRun,
          maxFixCycles: deps.config.maxFixCycles,
          maxReviewParseRetries: deps.config.maxReviewParseRetries,
          rounds: preloadedCheckpoint.reviewState.rounds,
          remainingFindings: [],
        };

        const pubRes = await publishApprovedPullRequest({
          publisher: activePublisher,
          repositoryId: deps.repositoryId,
          ticketId: deps.ticketId,
          branch: preloadedCheckpoint.branch,
          base: effectiveBase,
          headSha: preloadedCheckpoint.headSha,
          policyDigest,
          approval,
          prCopy,
          keepExistingCopy: preloadedCheckpoint.keepCopyOfPull !== undefined,
          ancestryVerified: quickFacts.existing?.containsBase ?? true,
          secrets,
        });

        if (pubRes.ok) {
          const publishedCopy: GeneratedPrCopy = { ...prCopy, ...pubRes.keptCopy };
          const basePubState: PublicationCheckpointState = {
            prNumber: pubRes.pull.number,
            prUrl: pubRes.pull.url,
            baseBranch: pubRes.pull.baseRef,
            baseSha: pubRes.pull.baseSha,
            headSha: pubRes.pull.headSha,
            title: publishedCopy.title,
            bodyDigest: publishedCopy.bodyDigest,
            action: pubRes.action,
            checkReported: preloadedCheckpoint.publicationState?.checkReported ?? false,
            ...(preloadedCheckpoint.publicationState?.checkName === undefined
              ? {}
              : { checkName: preloadedCheckpoint.publicationState.checkName }),
            ...(preloadedCheckpoint.publicationState?.checkRunId === undefined
              ? {}
              : { checkRunId: preloadedCheckpoint.publicationState.checkRunId }),
            ...(preloadedCheckpoint.publicationState?.checkExternalId === undefined
              ? {}
              : { checkExternalId: preloadedCheckpoint.publicationState.checkExternalId }),
          };

          const saveFastCheckpoint = async (
            stage: CheckpointStage,
            publicationState: PublicationCheckpointState,
          ): Promise<CheckpointRecord> => {
            const rec: CheckpointRecord = {
              schemaVersion: CHECKPOINT_SCHEMA_VERSION,
              repositoryId: deps.repositoryId,
              ticketId: deps.ticketId,
              branch: preloadedCheckpoint.branch,
              baseBranch: effectiveBase.branch,
              baseSha: effectiveBase.sha,
              headSha: preloadedCheckpoint.headSha,
              policyDigest,
              stage,
              round: preloadedCheckpoint.round,
              runId,
              attempt: resumeAttempt,
              updatedAt: clock.nowIso(),
              checkStatus: "passed",
              newCommits: preloadedCheckpoint.newCommits ?? 0,
              ...(preloadedCheckpoint.reviewState === undefined ? {} : { reviewState: preloadedCheckpoint.reviewState }),
              prCopyState,
              publicationState,
              ...(preloadedCheckpoint.keepCopyOfPull === undefined
                ? {}
                : { keepCopyOfPull: preloadedCheckpoint.keepCopyOfPull }),
            };
            if (deps.checkpoints !== undefined) {
              await deps.checkpoints.save(rec);
            }
            return rec;
          };

          await saveFastCheckpoint("published", basePubState);
          await safeNotify(notifier, {
            type: "pr-published",
            repositoryId: deps.repositoryId,
            ticketId: deps.ticketId,
            displayId,
            branch: preloadedCheckpoint.branch,
            baseBranch: effectiveBase.branch,
            baseSha: effectiveBase.sha,
            headSha: preloadedCheckpoint.headSha,
            prNumber: pubRes.pull.number,
            prUrl: pubRes.pull.url,
            action: pubRes.action,
            runId,
            ...(deps.runUrl === undefined ? {} : { runUrl: deps.runUrl }),
            timestamp: clock.nowIso(),
          });

          let checkReport: CheckReportOutcome;
          let stageResult: AwaitingHumanOutcome = { stageUpdated: false };
          let finalCheckpoint: CheckpointRecord;

          if (effectiveCheckReporter === undefined) {
            checkReport = skippedCheckReport;
            finalCheckpoint = await saveFastCheckpoint("published", basePubState);
            if (deps.withoutIndependentCheck === true) {
              stageResult = await moveToAwaitingHuman(pubRes.pull, secrets);
            }
          } else {
            const reportRes = await reportIndependentReviewCheck({
              reporter: effectiveCheckReporter,
              repositoryId: deps.repositoryId,
              prNumber: pubRes.pull.number,
              approval,
              policyDigest,
              checkName: approvalCheckName,
              secrets,
              ...(deps.runUrl === undefined ? {} : { runUrl: deps.runUrl }),
            });
            if (reportRes.ok) {
              checkReport = {
                status: "reported",
                checkRun: reportRes.checkRun,
                externalId: reportRes.externalId,
                checkName: reportRes.checkName,
              };
              stageResult = await moveToAwaitingHuman(pubRes.pull, secrets);
              finalCheckpoint = await saveFastCheckpoint("reported", {
                ...basePubState,
                checkReported: true,
                checkName: reportRes.checkName,
                checkRunId: reportRes.checkRun.id,
                checkExternalId: reportRes.externalId,
              });
              await safeNotify(notifier, {
                type: "check-reported",
                repositoryId: deps.repositoryId,
                ticketId: deps.ticketId,
                prNumber: pubRes.pull.number,
                checkName: reportRes.checkName,
                externalId: reportRes.externalId,
                headSha: preloadedCheckpoint.headSha,
                checkRunId: reportRes.checkRun.id,
                runId,
                timestamp: clock.nowIso(),
              });
            } else {
              checkReport = { status: "failed", code: reportRes.code, detail: reportRes.detail };
              finalCheckpoint = await saveFastCheckpoint("published", {
                ...basePubState,
                checkReported: false,
                checkReportError: reportRes.detail,
              });
              await safeNotify(notifier, {
                type: "check-report-failed",
                repositoryId: deps.repositoryId,
                ticketId: deps.ticketId,
                prNumber: pubRes.pull.number,
                checkName: approvalCheckName,
                headSha: preloadedCheckpoint.headSha,
                code: reportRes.code,
                detail: reportRes.detail,
                runId,
                timestamp: clock.nowIso(),
              });
            }
          }

          return {
            outcome: "published",
            ticketId: deps.ticketId,
            displayId,
            branch: preloadedCheckpoint.branch,
            base: effectiveBase,
            head: preloadedCheckpoint.headSha,
            resumed: true,
            resumedFromCheckpoint: true,
            newCommits: preloadedCheckpoint.newCommits ?? 0,
            fixCyclesRun: reviewRecord.fixCyclesRun,
            check: { status: "passed" },
            review: reviewRecord,
            approval,
            prCopy: publishedCopy,
            pull: pubRes.pull,
            publishAction: pubRes.action,
            autoMerge: false,
            checkReport,
            ...stageResult,
            checkpoint: finalCheckpoint,
            next:
              checkReport.status === "reported" || (checkReport.status === "skipped" && deps.withoutIndependentCheck === true)
                ? "human-review"
                : "retry-report",
          };
        }

        // Fail closed when resuming a published/pr-copied checkpoint hits a remote PR mismatch or API error:
        // never fall through into re-running expensive model stages on a diverged remote PR.
        const fastFailCode: BlockCode =
          pubRes.code === "base-drift" || pubRes.code === "pr-base-mismatch" ? "base-drift" : "publish-failed";
        const fastReasons: readonly BlockReason[] = [{ code: fastFailCode, detail: pubRes.detail }];
        const labelError = await attemptWrite(() => deps.writer.target.setStage(deps.ticketId, "blocked"));
        const blockedRunData: BlockedRun = {
          outcome: "blocked",
          ticketId: deps.ticketId,
          displayId,
          branch: preloadedCheckpoint.branch,
          base: effectiveBase,
          head: preloadedCheckpoint.headSha,
          published: "up-to-date",
          resumed: true,
          newCommits: preloadedCheckpoint.newCommits ?? 0,
          check: { status: "passed" },
          reasons: fastReasons,
          review: reviewRecord,
          checkpoint: preloadedCheckpoint,
        };
        const handoverBody = renderHandover(blockedRunData, {
          secrets,
          labels: policy.labels,
          ...(deps.runUrl === undefined ? {} : { runUrl: deps.runUrl }),
          ...(labelError === null ? {} : { labelError }),
        });
        const commentError = await attemptWrite(() => deps.writer.target.postHandover(deps.ticketId, handoverBody));
        await safeNotify(notifier, {
          type: "blocked",
          repositoryId: deps.repositoryId,
          ticketId: deps.ticketId,
          displayId,
          branch: preloadedCheckpoint.branch,
          headSha: preloadedCheckpoint.headSha,
          reasons: fastReasons,
          runId,
          ...(deps.runUrl === undefined ? {} : { runUrl: deps.runUrl }),
          timestamp: clock.nowIso(),
        });
        return {
          ...blockedRunData,
          handover: {
            labelled: labelError === null,
            commented: commentError === null,
            failures: [
              ...(labelError === null ? [] : [`could not label ${displayId} ${policy.labels.blocked}: ${labelError}`]),
              ...(commentError === null ? [] : [`could not post handover comment on ${displayId}: ${commentError}`]),
            ],
          },
        };
      } else if (fastResume.status === "invalidate" && deps.checkpoints !== undefined) {
        await deps.checkpoints.clear(deps.repositoryId, deps.ticketId);
        await safeNotify(notifier, {
          type: "checkpoint-invalidated",
          repositoryId: deps.repositoryId,
          ticketId: deps.ticketId,
          reasonCode: fastResume.reasonCode,
          detail: fastResume.detail,
          runId,
          timestamp: clock.nowIso(),
        });
      }
    }
  }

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
  const initialSelection = selectTicket(initialSnapshot, deps.ticketId, deps.baseOverride);
  if (!initialSelection.ok) {
    return refuse("eligibility", [initialSelection.reason]);
  }
  displayId = initialSelection.ticket.displayId;

  if (!isValidTicketId(deps.ticketId)) {
    return refuse("ticket", [`${JSON.stringify(deps.ticketId)} is not a valid ticket ID`]);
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
  if (!effectiveStopAfterVerify) {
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

  // Provider-separated downstream stages (`review`, `fix`, `pr-writer`) must verify
  // their required prior checkpoint BEFORE spending any model calls on preflight.
  if (roleScope === "review" || roleScope === "fix" || roleScope === "pr-writer") {
    if (roleScope === "pr-writer" && deps.config.prCopyMode !== "llm") {
      return refuse("eligibility", ['role scope "pr-writer" requires prCopyMode "llm"']);
    }
    const preFacts = await deps.workspace.inspect(deps.ticketId, initialSelection.base);
    const prePlan = planBranch(preFacts);
    if (prePlan.kind === "refuse" || prePlan.kind === "block") {
      return refuse("base", [prePlan.reason]);
    }
    const preRemoteHead = prePlan.kind === "resume" ? prePlan.tip : null;
    const preResume = evaluateCheckpointResume(preloadedCheckpoint, {
      repositoryId: deps.repositoryId,
      ticketId: deps.ticketId,
      baseBranch: prePlan.base.branch,
      baseSha: prePlan.base.sha,
      policyDigest,
      remoteHeadSha: preRemoteHead,
    });
    if (
      preResume.status !== "resume" ||
      preResume.checkpoint.headSha === null ||
      preRemoteHead !== preResume.checkpoint.headSha
    ) {
      const detail =
        preResume.status === "invalidate"
          ? preResume.detail
          : `role scope "${roleScope}" requires a valid prior checkpoint matching the remote branch head`;
      return refuse("eligibility", [detail]);
    }
    const cp = preResume.checkpoint;
    const cpHeadSha = cp.headSha;
    if (cpHeadSha === null) {
      return refuse("eligibility", [`role scope "${roleScope}" requires a checkpoint with a non-null headSha`]);
    }
    if (roleScope === "review") {
      const readyForReview =
        (cp.stage === "verified" || cp.stage === "fixed") && cp.checkStatus === "passed";
      if (!readyForReview) {
        return refuse("eligibility", [
          `role scope "review" requires a verified or fixed checkpoint with passed checks (found stage "${cp.stage}")`,
        ]);
      }
    } else if (roleScope === "fix") {
      if (cp.stage !== "reviewed" || (cp.reviewState?.outstandingFindings.length ?? 0) === 0) {
        return refuse("eligibility", [
          `role scope "fix" requires a "reviewed" checkpoint with outstanding findings (found stage "${cp.stage}")`,
        ]);
      }
    } else {
      const approvedEv = cp.reviewState?.approvedEvidence;
      const approvalValid =
        cp.stage === "reviewed" &&
        approvedEv !== undefined &&
        validateReviewApproval(approvedEv, {
          baseBranch: prePlan.base.branch,
          baseSha: prePlan.base.sha,
          headSha: cpHeadSha,
          policyDigest,
        }).valid;
      if (!approvalValid) {
        return refuse("eligibility", [
          'role scope "pr-writer" requires an approved "reviewed" checkpoint matching base, head, and policy',
        ]);
      }
    }
  }

  // 2. Model preflight (always runs with verified model checks enforced by config/mode).
  const scopedPreflightRoles = roleScope === "all" ? undefined : rolesForEngineerScope(roleScope, deps.config);
  const report: PreflightReport =
    deps.preflight.kind === "report"
      ? deps.preflight.report
      : await runPreflight({
          mode: deps.mode,
          config: deps.config,
          ...(scopedPreflightRoles === undefined ? {} : { roles: scopedPreflightRoles }),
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
  const selected = selectTicket(snapshot, deps.ticketId, deps.baseOverride);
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

  const needsImplementRole = roleScope === "all" || roleScope === "implement";
  const needsReviewRole = (roleScope === "all" && !effectiveStopAfterVerify) || roleScope === "review";
  const needsFixRole = (roleScope === "all" && !effectiveStopAfterVerify) || roleScope === "fix";
  const needsPrWriterRole =
    runsPrCopy && deps.config.prCopyMode === "llm" && (roleScope === "all" || roleScope === "pr-writer");

  const reportImplement = report.roles.find((role) => role.role === "implement")?.assignment;
  const reportReview = report.roles.find((role) => role.role === "review")?.assignment;
  const reportFix = report.roles.find((role) => role.role === "fix")?.assignment;
  const reportPrWriter = report.roles.find((role) => role.role === "pr-writer")?.assignment;

  if (needsImplementRole && reportImplement === undefined) {
    return refuse("preflight", ["the preflight resolved no model assignment for implementation"], report);
  }
  if (needsReviewRole && reportReview === undefined) {
    return refuse("preflight", ["the preflight must resolve a review role assignment"], report);
  }
  if (needsFixRole && reportFix === undefined) {
    return refuse("preflight", ["the preflight must resolve a fix role assignment"], report);
  }
  if (needsPrWriterRole && (reportPrWriter ?? deps.config.roles["pr-writer"]) === undefined) {
    return refuse("preflight", ["the preflight must resolve a pr-writer role assignment"], report);
  }

  const implementAssignment = reportImplement ?? deps.config.roles.implement;
  const reviewAssignment = reportReview ?? deps.config.roles.review;
  const fixAssignment = reportFix ?? deps.config.roles.fix;
  const prWriterAssignment = reportPrWriter ?? deps.config.roles["pr-writer"];

  if (!effectiveStopAfterVerify) {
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

  let implementCredentialsEnv: Readonly<Record<string, string>> = {};
  if (needsImplementRole) {
    const implCreds = resolveIsolatedRoleEnv(implementAssignment, deps.preflight.hostEnv, deps.config);
    if (!implCreds.ok) return refuse("preflight", implCreds.reasons, report);
    implementCredentialsEnv = implCreds.env;
  }

  let reviewCredentials: Readonly<Record<string, string>> = {};
  let fixCredentials: Readonly<Record<string, string>> = {};
  let prWriterCredentials: Readonly<Record<string, string>> = {};
  if (needsReviewRole) {
    const revCreds = resolveIsolatedRoleEnv(reviewAssignment, deps.preflight.hostEnv, deps.config);
    if (!revCreds.ok) return refuse("preflight", revCreds.reasons, report);
    reviewCredentials = revCreds.env;
  }
  if (needsFixRole) {
    const fCreds = resolveIsolatedRoleEnv(fixAssignment, deps.preflight.hostEnv, deps.config);
    if (!fCreds.ok) return refuse("preflight", fCreds.reasons, report);
    fixCredentials = fCreds.env;
  }
  if (needsPrWriterRole && prWriterAssignment !== undefined) {
    const prCreds = resolveIsolatedRoleEnv(prWriterAssignment, deps.preflight.hostEnv, deps.config);
    if (!prCreds.ok) return refuse("preflight", prCreds.reasons, report);
    prWriterCredentials = prCreds.env;
  }

  const branch = factoryBranch(deps.ticketId, policy.branchPrefix);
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
  const facts = await deps.workspace.inspect(deps.ticketId, selected.base);
  const plan = planBranch(facts);
  if (plan.kind === "refuse") {
    return refuse("base", [plan.reason], report);
  }

  const existingCheckpoint = preloadedCheckpoint;

  let attempt = 1;
  let checkpointToSave: CheckpointRecord | undefined;
  /** The open PR whose copy still fits. Every checkpoint carries it on, until an agent works on the branch. */
  let keepCopyOfPull: number | undefined;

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
      readonly prCopyState?: PrCopyCheckpointState;
      readonly publicationState?: PublicationCheckpointState;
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
      ...(fields.prCopyState === undefined ? {} : { prCopyState: fields.prCopyState }),
      ...(fields.publicationState === undefined ? {} : { publicationState: fields.publicationState }),
      ...(keepCopyOfPull === undefined ? {} : { keepCopyOfPull }),
    };
    checkpointToSave = record;
    if (deps.checkpoints !== undefined) {
      await deps.checkpoints.save(record);
    }
    return record;
  };

  const block = async (
    runData: Omit<BlockedRun, "outcome" | "ticketId" | "displayId" | "branch">,
  ): Promise<BlockedResult> => {
    const run: BlockedRun = {
      outcome: "blocked",
      ticketId: deps.ticketId,
      displayId,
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
      displayId,
      branch,
      headSha: run.head,
      ...(run.recoveryRef === undefined ? {} : { recoveryRef: run.recoveryRef }),
      reasons: run.reasons,
      runId,
      ...(deps.runUrl === undefined ? {} : { runUrl: deps.runUrl }),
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
    keepCopyOfPull = resumeDecision.skipImplement ? resumeDecision.checkpoint.keepCopyOfPull : undefined;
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
    // With a publisher the run continues instead, so an approval reached without one can still become a PR.
    if (
      !effectiveStopAfterVerify &&
      !runsPrCopy &&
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
      effectiveStopAfterVerify &&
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
        ...(resumeDecision.checkpoint.reviewState === undefined ? {} : { reviewState: resumeDecision.checkpoint.reviewState }),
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
          keepCopyOfPull = undefined;
          const run = await session.runAgent({
            prompt: builtPrompt.prompt,
            assignment: implementAssignment,
            env: implementCredentialsEnv,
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
          env: implementCredentialsEnv,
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
        // A later provider-separated review job still has to answer the findings this run started with.
        ...(resumedFromCheckpoint && resumeDecision.status === "resume" && resumeDecision.checkpoint.reviewState !== undefined
          ? { reviewState: resumeDecision.checkpoint.reviewState }
          : {}),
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

    if (effectiveStopAfterVerify) {
      return {
        outcome: "ready-for-review",
        ticketId: deps.ticketId,
        displayId,
        branch,
        base: plan.base,
        head: currentHead,
        resumed,
        resumedFromCheckpoint,
        newCommits: totalNewCommits,
        check: lastCheck,
        checkpoint: verifiedCheckpoint,
        next: "independent-review",
      };
    }

    // 11. Independent Review & Bounded Fix Loop.
    const activeSession = session;

    const maxFixCycles = fixCyclesForScope(
      roleScope,
      deps.fixBudget?.maxFixCycles ?? deps.config.maxFixCycles,
      deps.fixBudget?.alreadyRun,
    );
    const maxReviewParseRetries = deps.config.maxReviewParseRetries;
    const reviewStructuredMode = deps.config.registry.harnesses[reviewAssignment.harness].structuredOutput;
    const reviewOutputSchema =
      reviewStructuredMode === "native-json-schema" ? REVIEW_VERDICT_JSON_SCHEMA : undefined;

    // Restore review state when resuming from a reviewed/fixed checkpoint.
    const restoredReviewState =
      resumeDecision.status === "resume" ? resumeDecision.checkpoint.reviewState : undefined;

    let fixCyclesRun = Math.max(restoredReviewState?.fixCyclesRun ?? 0, deps.fixBudget?.alreadyRun ?? 0);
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

    const buildReviewRecord = (
      status: ReviewRecord["status"],
      remaining: readonly ReviewFinding[] = outstandingFindings,
    ): ReviewRecord => ({
      status,
      fixCyclesRun,
      maxFixCycles,
      maxReviewParseRetries,
      rounds,
      remainingFindings: remaining,
    });

    const parkReviewBlock = async (
      reasons: readonly BlockReason[],
      published: PublishResult["status"] | "not-attempted" = "up-to-date",
      recoveryRef?: string,
    ): Promise<BlockedResult> => {
      const reviewRecord = buildReviewRecord("blocked");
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

    const runPrCopyAndPublish = async (approvedInput: {
      readonly round: number;
      readonly diff: Awaited<ReturnType<WorkSession["diffAgainstBase"]>>;
      readonly reviewRecord: ReviewRecord;
      readonly approval: ApprovedReviewEvidence;
    }): Promise<ApprovedResult | PublishedResult | BlockedResult> => {
      const { round, diff, reviewRecord, approval } = approvedInput;
      // 12. PR Copy stage: small `pr-writer` model in `make-a-pr` format by default, or deterministic opt-out.
      const allSecrets = collectRedactableValues({
        hostEnv: deps.preflight.hostEnv,
        sandboxEnv: {
          ...implementCredentialsEnv,
          ...reviewCredentials,
          ...fixCredentials,
          ...prWriterCredentials,
        },
        extraSecrets: secrets,
      });
      const prContext: DeterministicPrCopyInput = {
        ticket: {
          id: selected.ticket.id,
          displayId: selected.ticket.displayId,
          title: selected.ticket.title,
          body: selected.ticket.body,
          ...(selected.ticket.url === undefined ? {} : { url: selected.ticket.url }),
          parent:
            loadedParent.parent === null
              ? null
              : { displayId: loadedParent.parent.displayId, title: loadedParent.parent.title },
        },
        branch,
        base: plan.base,
        headSha: currentHead,
        diff,
        checkCommand: deps.prompt.checkCommand,
        check: lastCheck,
        review: reviewRecord,
        approval,
        secrets: allSecrets,
        ...(deps.runUrl === undefined ? {} : { runUrl: deps.runUrl }),
      };

      let prCopy: GeneratedPrCopy;
      if (keepCopyOfPull !== undefined) {
        // Publish takes only the evidence from this, or all of it if the PR is gone by then.
        prCopy = generateDeterministicPrCopy(prContext);
      } else if (deps.config.prCopyMode === "llm" && prWriterAssignment !== undefined) {
        const prStructuredMode = deps.config.registry.harnesses[prWriterAssignment.harness].structuredOutput;
        const prOutputSchema = prStructuredMode === "native-json-schema" ? PR_COPY_JSON_SCHEMA : undefined;
        const prWriterRules = getPrWriterRules(deps.prompt.skills);
        const prPrompt = buildPrWriterPrompt({
          ...prContext,
          structuredOutputMode: prStructuredMode,
          ...(prWriterRules === undefined ? {} : { prWriterRules }),
        });
        const prOutcome = await activeSession.runReview({
          prompt: prPrompt,
          assignment: prWriterAssignment,
          env: prWriterCredentials,
          limits: deps.prWriterLimits ?? prWriterAssignment.limits,
          mode: "pr-writer",
          ...(prOutputSchema === undefined ? {} : { outputSchema: prOutputSchema }),
          structuredOutputMode: prStructuredMode,
        });

        // Fail-closed on checkout mutation (never publish a branch mutated by pr-writer).
        if (prOutcome.mutated) {
          return await parkReviewBlock([
            {
              code: "pr-copy-failed",
              detail:
                prOutcome.mutationDetail ??
                `pr-writer attempted to mutate read-only checkout (${prOutcome.mutatedFiles.join(", ")})`,
            },
          ]);
        }

        let llmFailure: string | null = null;
        let parsedLlm: { readonly title: string; readonly body: string } | null = null;
        if (prOutcome.run.sandboxFailed === true) {
          llmFailure = prOutcome.run.error ?? "pr-writer sandbox failed";
        } else if (prOutcome.run.timedOut) {
          llmFailure = "pr-writer timed out";
        } else {
          const prFinal = finalResult(prWriterAssignment.harness, prOutcome.run.lines);
          if (prFinal === undefined) {
            llmFailure = prOutcome.run.error ?? `no ${prWriterAssignment.harness} output from pr-writer`;
          } else if (prFinal.kind === "error") {
            llmFailure = prFinal.text;
          } else {
            const parsed = parsePrWriterOutput({
              structuredOutput: prFinal.structuredOutput,
              text: prFinal.text,
            });
            if (!parsed.ok) {
              llmFailure = parsed.reason;
            } else {
              const shapeCheck = validateMakeAPrBody(parsed.body);
              if (shapeCheck.ok) {
                parsedLlm = { title: parsed.title, body: parsed.body };
              } else {
                llmFailure = `invalid make-a-pr format: ${shapeCheck.reason}`;
              }
            }
          }
        }

        if (parsedLlm !== null) {
          prCopy = finalizeLlmPrCopy(parsedLlm, prContext);
        } else if (deps.prWriterFallback === "fail-closed") {
          return await parkReviewBlock([
            { code: "pr-copy-failed", detail: `LLM pr-writer failed: ${llmFailure ?? "unknown error"}` },
          ]);
        } else {
          const failureReason = llmFailure ?? "unknown error";
          const fallback = generateDeterministicPrCopy(prContext, { fallbackReason: failureReason });
          prCopy = {
            ...fallback,
            warnings: [
              `LLM pr-writer failed (${failureReason}); fell back to deterministic PR copy.`,
              ...fallback.warnings,
            ],
          };
        }
      } else {
        prCopy = generateDeterministicPrCopy(prContext);
      }

      const prCopyState: PrCopyCheckpointState = {
        title: prCopy.title,
        body: prCopy.body,
        mode: prCopy.mode,
        reviewRecordIncluded: prCopy.reviewRecordIncluded,
        bodyDigest: prCopy.bodyDigest,
        ...(prCopy.warnings.length > 0 ? { warnings: prCopy.warnings } : {}),
        ...(prCopy.neutralisedClosingKeywords.length > 0
          ? { neutralisedClosingKeywords: prCopy.neutralisedClosingKeywords }
          : {}),
      };

      const prCopiedCheckpoint = await saveCheckpoint("pr-copied", {
        base: plan.base,
        headSha: currentHead,
        round,
        checkStatus: "passed",
        newCommits: totalNewCommits,
        reviewState: currentReviewState(approval),
        prCopyState,
      });

      if (activePublisher === undefined) {
        return {
          outcome: "approved",
          ticketId: deps.ticketId,
          displayId,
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
          prCopy,
          checkpoint: prCopiedCheckpoint,
          next: "publish",
        };
      }

      // 13. Publish stage (Contents + PR + Issues authority; never Checks write; never auto-merge).
      const prePublishDrift = await checkForBaseDrift("before PR publication");
      if (prePublishDrift !== null) {
        return await parkReviewBlock([prePublishDrift]);
      }

      const pubResult = await publishApprovedPullRequest({
        publisher: activePublisher,
        repositoryId: deps.repositoryId,
        ticketId: deps.ticketId,
        branch,
        base: plan.base,
        headSha: currentHead,
        policyDigest,
        approval,
        prCopy,
        keepExistingCopy: keepCopyOfPull !== undefined,
        ancestryVerified: true,
        secrets: allSecrets,
      });
      if (!pubResult.ok) {
        const blockCode: BlockCode = pubResult.code === "base-drift" ? "base-drift" : "publish-failed";
        return await parkReviewBlock([{ code: blockCode, detail: pubResult.detail }]);
      }

      const publishedCopy: GeneratedPrCopy = { ...prCopy, ...pubResult.keptCopy };
      const pubState: PublicationCheckpointState = {
        prNumber: pubResult.pull.number,
        prUrl: pubResult.pull.url,
        baseBranch: pubResult.pull.baseRef,
        baseSha: pubResult.pull.baseSha,
        headSha: pubResult.pull.headSha,
        title: publishedCopy.title,
        bodyDigest: publishedCopy.bodyDigest,
        action: pubResult.action,
        checkReported: false,
      };

      let finalCheckpoint = await saveCheckpoint("published", {
        base: plan.base,
        headSha: currentHead,
        round,
        checkStatus: "passed",
        newCommits: totalNewCommits,
        reviewState: currentReviewState(approval),
        prCopyState,
        publicationState: pubState,
      });

      await safeNotify(notifier, {
        type: "pr-published",
        repositoryId: deps.repositoryId,
        ticketId: deps.ticketId,
        displayId,
        branch,
        baseBranch: plan.base.branch,
        baseSha: plan.base.sha,
        headSha: currentHead,
        prNumber: pubResult.pull.number,
        prUrl: pubResult.pull.url,
        action: pubResult.action,
        runId,
        ...(deps.runUrl === undefined ? {} : { runUrl: deps.runUrl }),
        timestamp: clock.nowIso(),
      });

      // 14. Separate Report stage (Checks-write-only authority; binds external_id to pr-<number>:<baseSha>).
      let checkReport: CheckReportOutcome;
      let stageResult: AwaitingHumanOutcome = { stageUpdated: false };

      if (effectiveCheckReporter === undefined) {
        checkReport = skippedCheckReport;
        if (deps.withoutIndependentCheck === true) {
          stageResult = await moveToAwaitingHuman(pubResult.pull, allSecrets);
        }
      } else {
        const reportRes = await reportIndependentReviewCheck({
          reporter: effectiveCheckReporter,
          repositoryId: deps.repositoryId,
          prNumber: pubResult.pull.number,
          approval,
          policyDigest,
          checkName: approvalCheckName,
          secrets: allSecrets,
          ...(deps.runUrl === undefined ? {} : { runUrl: deps.runUrl }),
        });
        if (reportRes.ok) {
          checkReport = {
            status: "reported",
            checkRun: reportRes.checkRun,
            externalId: reportRes.externalId,
            checkName: reportRes.checkName,
          };
          stageResult = await moveToAwaitingHuman(pubResult.pull, allSecrets);
          finalCheckpoint = await saveCheckpoint("reported", {
            base: plan.base,
            headSha: currentHead,
            round,
            checkStatus: "passed",
            newCommits: totalNewCommits,
            reviewState: currentReviewState(approval),
            prCopyState,
            publicationState: {
              ...pubState,
              checkReported: true,
              checkName: reportRes.checkName,
              checkRunId: reportRes.checkRun.id,
              checkExternalId: reportRes.externalId,
            },
          });
          await safeNotify(notifier, {
            type: "check-reported",
            repositoryId: deps.repositoryId,
            ticketId: deps.ticketId,
            prNumber: pubResult.pull.number,
            checkName: reportRes.checkName,
            externalId: reportRes.externalId,
            headSha: currentHead,
            checkRunId: reportRes.checkRun.id,
            runId,
            timestamp: clock.nowIso(),
          });
        } else {
          checkReport = { status: "failed", code: reportRes.code, detail: reportRes.detail };
          finalCheckpoint = await saveCheckpoint("published", {
            base: plan.base,
            headSha: currentHead,
            round,
            checkStatus: "passed",
            newCommits: totalNewCommits,
            reviewState: currentReviewState(approval),
            prCopyState,
            publicationState: {
              ...pubState,
              checkReported: false,
              checkReportError: reportRes.detail,
            },
          });
          await safeNotify(notifier, {
            type: "check-report-failed",
            repositoryId: deps.repositoryId,
            ticketId: deps.ticketId,
            prNumber: pubResult.pull.number,
            checkName: approvalCheckName,
            headSha: currentHead,
            code: reportRes.code,
            detail: reportRes.detail,
            runId,
            timestamp: clock.nowIso(),
          });
        }
      }

      return {
        outcome: "published",
        ticketId: deps.ticketId,
        displayId,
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
        prCopy: publishedCopy,
        pull: pubResult.pull,
        publishAction: pubResult.action,
        autoMerge: false,
        checkReport,
        ...stageResult,
        checkpoint: finalCheckpoint,
        next:
          checkReport.status === "reported" || (checkReport.status === "skipped" && deps.withoutIndependentCheck === true)
            ? "human-review"
            : "retry-report",
      };
    };

    // Fast-path resume for an already-approved "reviewed" checkpoint when continuing into PR copy / publish
    // (including provider-separated `pr-writer` jobs): skip independent review with zero reviewer calls.
    if (
      resumingIntoReviewOrFix &&
      runsPrCopy &&
      resumeDecision.checkpoint.stage === "reviewed" &&
      restoredReviewState?.approvedEvidence !== undefined
    ) {
      const preApproved = restoredReviewState.approvedEvidence;
      const approvalCheck = validateReviewApproval(preApproved, {
        baseBranch: plan.base.branch,
        baseSha: plan.base.sha,
        headSha: currentHead,
        policyDigest,
      });
      if (approvalCheck.valid) {
        const prePrDrift = await checkForBaseDrift("before PR copy");
        if (prePrDrift !== null) {
          return await parkReviewBlock([prePrDrift]);
        }
        const diff = await session.diffAgainstBase();
        const reviewRecord = buildReviewRecord("approved", []);
        return await runPrCopyAndPublish({
          round: restoredReviewState.reviewRound,
          diff,
          reviewRecord,
          approval: preApproved,
        });
      }
      if (roleScope === "pr-writer") {
        return await parkReviewBlock([
          {
            code: approvalCheck.reasonCode === "base-drift" ? "base-drift" : "review-error",
            detail: approvalCheck.detail,
          },
        ]);
      }
    }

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

          const reviewRecord = buildReviewRecord("approved", []);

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

          if (!runsPrCopy) {
            return {
              outcome: "approved",
              ticketId: deps.ticketId,
              displayId,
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

          return await runPrCopyAndPublish({ round, diff, reviewRecord, approval });
        }

        // Persist reviewed checkpoint before entering the fix cycle (crash-resilient!).
        const reviewedCheckpoint = await saveCheckpoint("reviewed", {
          base: plan.base,
          headSha: currentHead,
          round,
          checkStatus: lastCheck.status,
          newCommits: totalNewCommits,
          reviewState: currentReviewState(),
        });

        // In provider-separated `review` scope, stop after a single review: actionable
        // findings hand off to the next round's fix job while fix cycles remain. The final
        // re-review, or zero actionable findings, fails closed so unapproved code never reaches Publish.
        if (roleScope === "review") {
          if (fixCyclesRun < maxFixCycles && outstandingFindings.length > 0) {
            const needsFixReview = buildReviewRecord("changes-requested");
            return {
              outcome: "needs-fix",
              ticketId: deps.ticketId,
              displayId,
              branch,
              base: plan.base,
              head: currentHead,
              resumed,
              resumedFromCheckpoint,
              newCommits: totalNewCommits,
              fixCyclesRun,
              check: lastCheck,
              review: needsFixReview,
              remainingFindings: outstandingFindings,
              checkpoint: reviewedCheckpoint,
              next: "fix",
            };
          }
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
          const remainingIds = outstandingFindings.map((f) => f.id).join(", ");
          return await parkReviewBlock([
            {
              code: deps.fixBudget?.exhaustedCode ?? "review-exhausted",
              detail: `review did not approve after ${String(fixCyclesRun)} / ${String(maxFixCycles)} fix cycle(s); remaining findings: ${remainingIds}`,
            },
          ]);
        }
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
            code: deps.fixBudget?.exhaustedCode ?? "review-exhausted",
            detail: `review did not approve after ${String(fixCyclesRun)} / ${String(maxFixCycles)} fix cycle(s); remaining findings: ${remainingIds || "(accounting violation)"}${accountingNote}${deps.fixBudget === undefined ? "" : `. ${deps.fixBudget.exhaustedAdvice}`}`,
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
      keepCopyOfPull = undefined;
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
      const fixedCheckpoint = await saveCheckpoint("fixed", {
        base: plan.base,
        headSha: currentHead,
        round: cycle,
        checkStatus: "passed",
        newCommits: totalNewCommits,
        reviewState: currentReviewState(),
      });

      if (roleScope === "fix") {
        const fixReviewRecord = buildReviewRecord("changes-requested");
        return {
          outcome: "ready-for-review",
          ticketId: deps.ticketId,
          displayId,
          branch,
          base: plan.base,
          head: currentHead,
          resumed,
          resumedFromCheckpoint,
          newCommits: totalNewCommits,
          check: fixCheck,
          review: fixReviewRecord,
          checkpoint: fixedCheckpoint,
          next: "independent-review",
        };
      }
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
      checkpointToSave?.stage === "fixed" ||
      checkpointToSave?.stage === "pr-copied" ||
      checkpointToSave?.stage === "published"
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
        ...(checkpointToSave?.prCopyState === undefined ? {} : { prCopyState: checkpointToSave.prCopyState }),
        ...(checkpointToSave?.publicationState === undefined
          ? {}
          : { publicationState: checkpointToSave.publicationState }),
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
