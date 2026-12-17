/**
 * Single-ticket delivery engine (`preflight -> claim -> implement -> verify`)
 * with versioned checkpoints, crash-resilient resume, parameterised base
 * branches for lightweight stacking, and unforgeable claim gating.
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
import type { ExecutionLimits } from "./harness-registry.ts";
import { renderHandover } from "./implement-handover.ts";
import {
  classifyImplementation,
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
import type { PublishResult } from "./publish-plan.ts";
import { previewQueue } from "./queue-preview.ts";
import { secretValuesFrom } from "./redaction.ts";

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

export type RunTicketResult = RefusedResult | BlockedResult | ReadyResult;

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

/**
 * Executes the single-ticket `preflight -> claim -> implement -> verify`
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
  if (implementAssignment === undefined) {
    return refuse("preflight", ["the preflight resolved no model assignment for implementation"], report);
  }

  const credentials = credentialPlan(implementAssignment.harness, deps.preflight.hostEnv, {
    registry: deps.config.registry,
    credentialMode: implementAssignment.credentialMode,
  });
  if (!credentials.ok) {
    return refuse("preflight", [credentials.reason], report);
  }
  const containerEnvProblems = checkContainerEnv(implementAssignment.harness, credentials.env, {
    registry: deps.config.registry,
    credentialMode: implementAssignment.credentialMode,
  });
  if (containerEnvProblems.length > 0) {
    return refuse("preflight", containerEnvProblems, report);
  }

  const branch = factoryBranch(issueNumber, policy.branchPrefix);
  const comments = await deps.tracker.readComments(deps.ticketId);
  const builtPrompt = buildImplementPrompt({
    ...(deps.prompt.template === undefined ? {} : { template: deps.prompt.template }),
    ticket: {
      id: selected.ticket.id,
      displayId: selected.ticket.displayId,
      title: selected.ticket.title,
      body: selected.ticket.body,
      comments,
      parent: loadedParent.parent,
    },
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

    // Verified checkpoint matching exact base, policy, and remote head: skip both implement and verify!
    if (resumeDecision.skipVerify && resumeDecision.skipImplement && resumeDecision.checkpoint.headSha !== null) {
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

  try {
    // 7. Claim ticket & persist claimed checkpoint.
    await deps.writer.target.setStage(deps.ticketId, "implementing");
    await saveCheckpoint("claimed", {
      base: plan.base,
      headSha: plan.kind === "resume" ? plan.tip : null,
    });
    await safeNotify(notifier, {
      type: "run-started",
      repositoryId: deps.repositoryId,
      ticketId: deps.ticketId,
      branch,
      runId,
      attempt,
      timestamp: clock.nowIso(),
    });

    // 8. Open workspace & run implementer (or skip implementer if resuming from exact implemented checkpoint).
    session = await deps.workspace.open(plan);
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
          env: credentials.env,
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
        env: credentials.env,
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

    let recoveryRef: string | undefined =
      published.status === "rejected" ? (published.quarantineRef ?? state.quarantineRef) : state.quarantineRef;

    if (reasons.length > 0) {
      // On rejected push, preserve commits under a unique non-force remote recovery branch when GitHost is wired.
      if (published.status === "rejected" && deps.gitHost !== undefined) {
        const recoveryBranch = buildRecoveryBranchName(branch, published.code, runId);
        const saved = await deps.gitHost
          .saveRecoveryBranch({
            sourceBranch: branch,
            recoveryBranch,
            commitSha: state.head,
            defaultBranch: defaultBranchName,
          })
          .catch(() => ({ ok: false as const, detail: "recovery branch save failed" }));
        if (saved.ok) {
          recoveryRef = saved.recoveryRef;
        }
      }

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

    const verifiedCheckpoint = await saveCheckpoint("verified", {
      base: plan.base,
      headSha: state.head,
      checkStatus: "passed",
      newCommits: state.newCommits,
    });

    await safeNotify(notifier, {
      type: "ready-for-review",
      repositoryId: deps.repositoryId,
      ticketId: deps.ticketId,
      branch,
      headSha: state.head,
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
      head: state.head,
      resumed,
      resumedFromCheckpoint,
      newCommits: state.newCommits,
      checkpoint: verifiedCheckpoint,
      next: "independent-review",
    };
  } catch (error) {
    const reasons: readonly BlockReason[] = [{ code: "orchestrator-error", detail: errorMessage(error) }];
    const head = checkpointToSave?.headSha ?? (plan.kind === "resume" ? plan.tip : null);
    const preservedStage: CheckpointStage = checkpointToSave?.stage === "implemented" ? "implemented" : "blocked";
    let savedOnCatch: CheckpointRecord | undefined = checkpointToSave;
    try {
      savedOnCatch = await saveCheckpoint(preservedStage, {
        base: plan.base,
        headSha: head,
        ...(checkpointToSave?.newCommits === undefined ? {} : { newCommits: checkpointToSave.newCommits }),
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
      ...(savedOnCatch === undefined ? {} : { checkpoint: savedOnCatch }),
    });
  } finally {
    await session?.close().catch(() => undefined);
  }
};

/** Alias matching reference naming (`implementIssue`) for single-ticket implementation. */
export const implementIssue = runTicket;
