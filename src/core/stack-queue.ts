/**
 * Decides what a stack needs next. The local runner and the GitHub Actions
 * workflow share this module, so both restack, park, and pick tickets by the
 * same rules. Only running the chosen ticket differs between them.
 *
 * Pure core module: all I/O goes through injected ports.
 */
import { findingsOfChangeRequest, nextChangeRequest, type ChangeRequestReader } from "./change-requests.ts";
import {
  CHECKPOINT_SCHEMA_VERSION,
  evaluateCheckpointResume,
  type CheckpointRecord,
  type CheckpointStore,
} from "./checkpoint.ts";
import type { ResolvedRunnerConfig } from "./config-schema.ts";
import type { FixBudget } from "./delivery-engine.ts";
import { compareTicketIds, isValidTicketId, type TicketId } from "./dependency-graph.ts";
import { renderHandover } from "./implement-handover.ts";
import type { BlockCode, BlockReason } from "./implement-outcome.ts";
import type { BaseRef } from "./issue-branch.ts";
import {
  ACTIVE_TICKET_STAGES,
  resolveDoneLabel,
  stagesOfLabels,
  type IssueTrackerWriter,
  type QueuePolicy,
  type QueueSnapshot,
  type ReadOnlyIssueTracker,
  type TrackedTicket,
} from "./issue-tracker.ts";
import { reconcileLinearSnapshot } from "./linear-tracker.ts";
import { openRunnerPulls, syncNativeStacks, type GitHubStackRegistrar, type StackRegistration } from "./native-stacks.ts";
import { assessPullReadiness, branchForTicket, type PullRequestRecord, type PullReview } from "./pull-evidence.ts";
import { shortSha } from "./primitives.ts";
import { previewQueue } from "./queue-preview.ts";
import {
  budgetOf,
  emptyRepairState,
  isSameWork,
  recordRestack,
  type ParkedWork,
  type RepairState,
  type RepairStateStore,
} from "./repair-state.ts";
import { cascadeRestack, type BranchRestacker, type PullBaseEditor, type RestackMove, type RestackStep } from "./restack.ts";
import type { ReviewFinding } from "./review-verdict.ts";

export const DEFAULT_CHANGE_REQUEST_FIX_CYCLES = 2;
export const DEFAULT_TICKETS_PER_DRAIN = 10;

/** Tickets one drain may run. Without `autoDrain` a pass runs one ticket. */
export const ticketLimitOf = ({ stack }: Pick<ResolvedRunnerConfig, "stack">): number =>
  stack.autoDrain ? (stack.maxTicketsPerDrain ?? DEFAULT_TICKETS_PER_DRAIN) : 1;

export const maxChangeRequestCyclesOf = ({ stack }: Pick<ResolvedRunnerConfig, "stack">): number =>
  stack.maxChangeRequestFixCycles ?? DEFAULT_CHANGE_REQUEST_FIX_CYCLES;

export type StackAutomationStop =
  /** Nothing else can run until a human or CI acts. */
  | "idle"
  | "limit-reached"
  /** Another run owns a ticket, or left a stale claim behind. */
  | "ticket-active"
  | "evidence-missing"
  /** The runner's host or an API failed, so trying more tickets would only repeat it. */
  | "host-fault";

export interface ParkedTicket {
  readonly ticketId: TicketId;
  readonly reason: BlockReason;
}

const EXHAUSTED: ReadonlySet<BlockCode> = new Set(["review-exhausted", "change-request-exhausted"]);

export type Resume =
  /** Fix these findings first, then review. */
  | { readonly kind: "fix-first"; readonly findings: readonly ReviewFinding[] }
  /** Re-run the checks, then review the commits as they are, with no implementer run. */
  | { readonly kind: "review-first"; readonly findings: readonly ReviewFinding[] }
  /** Let the engine decide from its own checkpoint. */
  | { readonly kind: "engine" };

export interface StackWork {
  readonly ticket: TrackedTicket;
  readonly base: BaseRef;
  readonly head: string | null;
  /** The change request being answered, or null when the ticket's ordinary budget applies. */
  readonly request: PullReview | null;
  readonly resume: Resume;
  /** Number of the open runner PR this work continues, when it has one. */
  readonly openPull?: number;
}

export type StackCandidate = StackWork | { readonly ticket: TrackedTicket; readonly park: Omit<ParkInput, "ticket"> } | null;

export interface ParkInput {
  readonly ticket: TrackedTicket;
  readonly reason: BlockReason;
  readonly base: BaseRef | null;
  readonly head: string | null;
  readonly reviewId?: number | null;
  readonly findings?: readonly ReviewFinding[];
}

interface OpenPull {
  readonly ticket: TrackedTicket;
  readonly pull: PullRequestRecord;
  readonly base: BaseRef;
  readonly head: string;
}


/** What choosing a ticket needs. With a read-only restacker, choosing writes nothing. */
export interface StackSelectorDeps {
  readonly config: ResolvedRunnerConfig;
  readonly policy: QueuePolicy;
  readonly repositoryId: string;
  readonly policyDigest: string;
  readonly checkpoints: CheckpointStore;
  readonly repairStates: RepairStateStore;
  readonly changeRequests: ChangeRequestReader;
  readonly restacker: BranchRestacker;
  /** True when the ticket's branch is already on the remote. */
  readonly branchExists: (ticketId: TicketId, base: BaseRef) => Promise<boolean>;
}

export interface StackSelector {
  readonly stateOf: (ticketId: TicketId) => Promise<RepairState>;
  readonly updateState: (ticketId: TicketId, change: (state: RepairState) => RepairState) => Promise<void>;
  readonly beforePush: (ticketId: TicketId, move: RestackMove) => Promise<void>;
  /** Picks a repair first, then the next unblocked ticket. */
  readonly choose: (
    snapshot: QueueSnapshot,
    steps: readonly RestackStep[],
    allowed?: (ticketId: TicketId) => boolean,
  ) => Promise<StackCandidate>;
}

export const createStackSelector = (deps: StackSelectorDeps): StackSelector => {
  const { config, policy, repositoryId, policyDigest, checkpoints, repairStates } = deps;
  const vocab = policy.labels;
  const maxRequestCycles = maxChangeRequestCyclesOf(config);

  const stateOf = async (ticketId: TicketId): Promise<RepairState> =>
    (await repairStates.load(repositoryId, ticketId)) ?? emptyRepairState(repositoryId, ticketId);
  const updateState = async (ticketId: TicketId, change: (state: RepairState) => RepairState): Promise<void> =>
    repairStates.save(change(await stateOf(ticketId)));

  const beforePush = async (ticketId: TicketId, move: RestackMove): Promise<void> => {
    await updateState(ticketId, (state) => recordRestack(state, move));
    // The saved approval was for the old base, so it must not be reused.
    await checkpoints.clear(repositoryId, ticketId);
  };

  const repark = (item: { readonly ticket: TrackedTicket; readonly base: BaseRef; readonly head: string }, was: ParkedWork, used: string): StackCandidate => ({
    ticket: item.ticket,
    park: {
      reason: {
        code: was.reviewId === null ? "review-exhausted" : "change-request-exhausted",
        detail: `${used} Handing the ticket back does not reset it, and the branch has not changed since. ${was.findings.length === 0 ? "Read the last review in the run that blocked this ticket, push commits that resolve it" : "Push commits that resolve the findings below"}, then hand it back.`,
      },
      base: item.base,
      head: item.head,
      reviewId: was.reviewId,
      findings: was.findings,
    },
  });

  /** The earlier parking of the same piece of work: one change request, or the ordinary review loop. */
  const parkedFor = (state: RepairState, reviewId: number | null): ParkedWork | null =>
    state.parked?.reviewId === reviewId ? state.parked : null;

  /** The parking that still stands because its budget ran out and nobody changed the branch since. */
  const stillExhausted = (state: RepairState, reviewId: number | null, head: string): ParkedWork | null => {
    const was = parkedFor(state, reviewId);
    return was !== null && was.codes.some((code) => EXHAUSTED.has(code)) && isSameWork(state, was.headSha, head) ? was : null;
  };

  /** The repair an open runner PR needs, if any. */
  const repairOf = async (item: OpenPull): Promise<StackCandidate> => {
    const { ticket, pull, base, head } = item;
    const state = await stateOf(ticket.id);
    const handedBack = stagesOfLabels(ticket.labels, vocab).length === 0;
    const request = nextChangeRequest(pull, state);

    if (request !== null) {
      const budget = budgetOf(state, request.id);
      const spent = budget.fixCyclesRun >= maxRequestCycles ? stillExhausted(state, request.id, head) : null;
      if (spent !== null) {
        return repark(item, spent, `Change request ${request.id} already used its ${budget.fixCyclesRun} fix cycle(s).`);
      }
      const findings = findingsOfChangeRequest(request, await deps.changeRequests.readChangeRequest(pull.number, request.id));
      if (findings.length === 0) {
        const detail = `Formal change request ${request.id} has no text, so there is nothing to act on. Add a review that says what to change, or dismiss this one.`;
        return { ticket, park: { reason: { code: "change-request-empty", detail }, base, head } };
      }
      // If the branch moved since the review, somebody may have answered it already, so look before fixing.
      const kind = isSameWork(state, request.commitId, head) ? "fix-first" : "review-first";
      const unresolved = parkedFor(state, request.id)?.findings ?? [];
      return { ticket, base, head, request, resume: { kind, findings: unresolved.length > 0 ? unresolved : findings }, openPull: pull.number };
    }

    const reparkIfOrdinaryExhausted = (): StackCandidate => {
      const spent = state.ordinaryFixCycles >= config.maxFixCycles ? stillExhausted(state, null, head) : null;
      return spent === null
        ? null
        : repark(item, spent, `The review loop already used its ${state.ordinaryFixCycles} fix cycle(s).`);
    };

    const failingChecks = pull.headSha === head ? assessPullReadiness(pull, policy.approval) : null;
    if (failingChecks?.kind === "failing-checks") {
      const exhausted = reparkIfOrdinaryExhausted();
      if (exhausted !== null) return exhausted;
      const findings: readonly ReviewFinding[] = [
        {
          id: `CI-${String(pull.number)}`,
          axis: "correctness",
          severity: "blocking",
          file: ".",
          line: null,
          summary: failingChecks.detail,
          evidence: `${failingChecks.detail} on commit ${shortSha(head)}.`,
          suggestedFix: "Reproduce and fix the failing CI checks, verify all project checks pass, and commit the fix.",
        },
      ];
      return { ticket, base, head, request: null, resume: { kind: "fix-first", findings }, openPull: pull.number };
    }

    if (!handedBack && !state.needsReview) return null;
    const exhausted = reparkIfOrdinaryExhausted();
    if (exhausted !== null) return exhausted;
    const checkpoint = await checkpoints.load(repositoryId, ticket.id);
    const resumable = evaluateCheckpointResume(checkpoint, {
      repositoryId,
      ticketId: ticket.id,
      baseBranch: base.branch,
      baseSha: base.sha,
      policyDigest,
      remoteHeadSha: head,
    });
    // Already approved at exactly this commit and base: the engine only finishes publishing.
    if (resumable.status === "resume" && resumable.skipReview === true) {
      return { ticket, base, head, request: null, resume: { kind: "engine" }, openPull: pull.number };
    }
    const findings = parkedFor(state, null)?.findings ?? [];
    return { ticket, base, head, request: null, resume: { kind: "review-first", findings }, openPull: pull.number };
  };

  /** Picks the next repair: change requests first, and never above a PR that still needs work itself. */
  const nextRepair = async (snapshot: QueueSnapshot, steps: readonly RestackStep[], allowed: (ticketId: TicketId) => boolean): Promise<StackCandidate> => {
    const tickets = new Map(snapshot.tickets.map((ticket) => [ticket.id, ticket]));
    const pulls = openRunnerPulls(snapshot);
    const unsettled = new Set<string>();
    let firstOther: StackCandidate = null;
    for (const step of steps) {
      const ticket = tickets.get(step.ticketId);
      const pull = pulls.find((candidate) => candidate.number === step.pull);
      if ((step.status !== "up-to-date" && step.status !== "restacked") || ticket === undefined || pull === undefined) continue;
      const found = !allowed(ticket.id) ? null : await repairOf({ ticket, pull, base: step.base, head: step.tip });
      if (found === null && !unsettled.has(step.base.branch)) continue;
      const belowIsSettled = !unsettled.has(step.base.branch);
      unsettled.add(step.branch);
      if (found === null || !belowIsSettled) continue;
      if ("park" in found || found.request !== null) return found;
      firstOther ??= found;
    }
    return firstOther;
  };

  /** Picks the next unblocked ticket: extend the oldest stack first, then start the lowest ticket. */
  const nextStart = async (snapshot: QueueSnapshot, allowed: (ticketId: TicketId) => boolean): Promise<StackCandidate> => {
    const preview = previewQueue(snapshot);
    const stackAge = (label: string | null): number => {
      const index = preview.stacks?.findIndex((stack) => stack.label === label) ?? -1;
      return index < 0 ? Number.MAX_SAFE_INTEGER : index;
    };
    const starts = preview.order
      .filter(({ id }) => isValidTicketId(id) && allowed(id))
      .flatMap(({ id, verdict }) => (verdict.kind === "eligible" && verdict.action.kind === "start" ? [{ id, base: verdict.action.base }] : []))
      .sort((a, b) => stackAge(a.base.stack) - stackAge(b.base.stack) || compareTicketIds(a.id, b.id));
    const [start] = starts;
    const ticket = snapshot.tickets.find((candidate) => candidate.id === start?.id);
    if (start === undefined || ticket === undefined) return null;

    let base: BaseRef = { branch: start.base.branch, sha: start.base.sha };
    if (!(await deps.branchExists(ticket.id, base))) return { ticket, base, head: null, request: null, resume: { kind: "engine" } };

    // An earlier run left a branch without a PR. Bring it onto the base chosen now before resuming it.
    const branch = branchForTicket(ticket.id, policy.branchPrefix);
    const before = await stateOf(ticket.id);
    const moved = await deps.restacker.restack({
      ticketId: ticket.id,
      branch,
      baseBranch: base.branch,
      adoptUnrecorded: before.parked !== null,
      beforePush: (move) => beforePush(ticket.id, move),
    });
    if (moved.status === "failed") throw new Error(moved.detail);
    if (moved.status === "conflict" || moved.status === "refused") {
      const code = moved.status === "conflict" ? "restack-conflict" : "restack-refused";
      const detail = `${moved.detail}. Nothing was pushed. Rebase ${branch} onto ${base.branch} by hand, push it, then hand the ticket back.`;
      return { ticket, park: { reason: { code, detail }, base: null, head: moved.tip } };
    }
    base = { branch: base.branch, sha: moved.baseSha };
    const head = moved.status === "restacked" ? moved.newTip : moved.tip;
    const state = await stateOf(ticket.id);
    const spent = state.ordinaryFixCycles >= config.maxFixCycles ? stillExhausted(state, null, head) : null;
    if (spent !== null) {
      return repark({ ticket, base, head }, spent, `The review loop already used its ${state.ordinaryFixCycles} fix cycle(s).`);
    }
    const built = state.parked !== null && (state.parked.checkPassed || state.ordinaryFixCycles > 0);
    return {
      ticket,
      base,
      head,
      request: null,
      resume: built ? { kind: "review-first", findings: state.parked.findings } : { kind: "engine" },
    };
  };

  return {
    stateOf,
    updateState,
    beforePush,
    choose: async (snapshot, steps, allowed = () => true) =>
      (await nextRepair(snapshot, steps, allowed)) ?? (await nextStart(snapshot, allowed)),
  };
};

/** Why nothing may start from this snapshot at all, or null. */
export const queueStop = (snapshot: QueueSnapshot): { readonly stop: StackAutomationStop; readonly detail: string } | null => {
  for (const [name, evidence] of [["default branch", snapshot.defaultBranch], ["pull requests", snapshot.pulls]] as const) {
    if (evidence.status === "missing") return { stop: "evidence-missing", detail: `the ${name} could not be read: ${evidence.reason}` };
  }
  const active = snapshot.tickets.find(
    (ticket) =>
      ticket.state === "open" &&
      stagesOfLabels(ticket.labels, snapshot.policy.labels).some((stage) => ACTIVE_TICKET_STAGES.includes(stage)),
  );
  return active === undefined
    ? null
    : { stop: "ticket-active", detail: `${active.displayId} is owned by another run; if none is running, remove its stage label to hand it back` };
};

/** The fix budget of one piece of work: a change request's own, or the ticket's ordinary one. */
export const fixBudgetFor = (work: {
  readonly reviewId: number | null;
  readonly maxFixCycles: number;
  readonly alreadyRun: number;
}): FixBudget => {
  const { reviewId, maxFixCycles, alreadyRun } = work;
  const unchanged = "Handing the ticket back does not reset this budget: push commits that resolve the findings first.";
  return reviewId === null
    ? { maxFixCycles, alreadyRun, exhaustedCode: "review-exhausted", exhaustedAdvice: unchanged }
    : {
        maxFixCycles,
        alreadyRun,
        exhaustedCode: "change-request-exhausted",
        exhaustedAdvice: `This budget belongs to formal change request ${reviewId}. ${unchanged} A new formal review gets its own budget.`,
      };
};

/** The budget left for the chosen work, from the ticket's stored state. */
export const budgetForWork = (work: StackWork, state: RepairState, config: ResolvedRunnerConfig): FixBudget =>
  fixBudgetFor(
    work.request === null
      ? { reviewId: null, maxFixCycles: config.maxFixCycles, alreadyRun: state.ordinaryFixCycles }
      : {
          reviewId: work.request.id,
          maxFixCycles: maxChangeRequestCyclesOf(config),
          alreadyRun: budgetOf(state, work.request.id).fixCyclesRun,
        },
  );

/** The checkpoint that starts the engine at the right stage, or null when it should decide for itself. */
export const seedCheckpoint = (
  work: StackWork,
  context: {
    readonly repositoryId: string;
    readonly branchPrefix: string;
    readonly policyDigest: string;
    readonly runId: string;
    readonly now: string;
    readonly alreadyRun: number;
  },
): CheckpointRecord | null => {
  const { ticket, base, head, resume, openPull } = work;
  if (resume.kind === "engine" || head === null) return null;
  const fixFirst = resume.kind === "fix-first";
  return {
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    repositoryId: context.repositoryId,
    ticketId: ticket.id,
    branch: branchForTicket(ticket.id, context.branchPrefix),
    baseBranch: base.branch,
    baseSha: base.sha,
    headSha: head,
    policyDigest: context.policyDigest,
    stage: fixFirst ? "reviewed" : "fixed",
    round: 0,
    runId: context.runId,
    attempt: 1,
    updatedAt: context.now,
    ...(fixFirst ? { checkStatus: "passed" as const } : {}),
    reviewState: {
      reviewRound: 0,
      fixCyclesRun: context.alreadyRun,
      outstandingFindings: resume.findings,
      allFindingIds: resume.findings.map((finding) => finding.id),
      rounds: [],
    },
    // A fix changes what the PR has to say, so only commits that are reviewed as they are keep its copy.
    ...(fixFirst || openPull === undefined ? {} : { keepCopyOfPull: openPull }),
  };
};

export interface StackQueueDeps extends StackSelectorDeps {
  readonly tracker: Pick<ReadOnlyIssueTracker, "readQueueSnapshot">;
  readonly target: IssueTrackerWriter;
  readonly registrar: GitHubStackRegistrar;
  readonly pullBases: PullBaseEditor;
  /** Values removed from every handover comment. */
  readonly secrets: readonly string[];
  readonly runUrl?: string;
}

export type StackAdvance =
  | { readonly kind: "work"; readonly work: StackWork }
  | { readonly kind: "stop"; readonly stop: StackAutomationStop; readonly detail: string };

export interface StackQueue extends StackSelector {
  /** Restacks, registers stacks, parks what needs a person, and returns the next ticket to run. */
  readonly advance: (options: {
    /** Set once the drain has run all the tickets it may: the stacks are still tidied, but nothing is chosen. */
    readonly limitReached?: string;
    readonly allowed?: (ticketId: TicketId) => boolean;
  }) => Promise<StackAdvance>;
  /** Branches moved, or that could not be moved, in order. */
  readonly restacks: readonly RestackStep[];
  /** Tickets parked without an engine run. */
  readonly parked: readonly ParkedTicket[];
  /** Outcome of the last native stack registration pass. */
  readonly stacks: () => readonly StackRegistration[];
}

export const createStackQueue = (deps: StackQueueDeps): StackQueue => {
  const { policy, tracker } = deps;
  const vocab = policy.labels;
  const selector = createStackSelector(deps);
  const { updateState, beforePush } = selector;
  const restacks: RestackStep[] = [];
  const parked: ParkedTicket[] = [];
  let stacks: readonly StackRegistration[] = [];

  const park = async ({ ticket, reason, base, head, reviewId = null, findings = [] }: ParkInput): Promise<void> => {
    await updateState(ticket.id, (state) => ({
      ...state,
      parked: { reviewId, headSha: head, codes: [reason.code], checkPassed: state.parked?.checkPassed ?? false, findings },
    }));
    await deps.target.setStage(ticket.id, "blocked");
    const handover = renderHandover(
      {
        outcome: "blocked",
        ticketId: ticket.id,
        displayId: ticket.displayId,
        branch: branchForTicket(ticket.id, policy.branchPrefix),
        base,
        head,
        published: "not-attempted",
        resumed: false,
        newCommits: 0,
        check: null,
        reasons: [reason],
        remainingFindings: findings,
      },
      {
        secrets: deps.secrets,
        labels: vocab,
        ...(deps.runUrl === undefined ? {} : { runUrl: deps.runUrl }),
      },
    );
    await deps.target.postHandover(ticket.id, handover);
    parked.push({ ticketId: ticket.id, reason });
  };

  const restackOpenPulls = async (snapshot: QueueSnapshot): Promise<readonly RestackStep[]> => {
    const steps = await cascadeRestack({ snapshot, restacker: deps.restacker, pullBases: deps.pullBases, beforePush });
    restacks.push(...steps.filter((step) => step.status !== "up-to-date" && step.status !== "skipped"));
    for (const step of steps) {
      if (step.status !== "conflict" && step.status !== "refused") continue;
      const ticket = snapshot.tickets.find((candidate) => candidate.id === step.ticketId);
      if (ticket === undefined) continue;
      await park({
        ticket,
        reason: {
          code: step.status === "conflict" ? "restack-conflict" : "restack-refused",
          detail: `${step.detail}. Nothing was pushed. Rebase ${step.branch} onto its base by hand, push it, then hand the ticket back.`,
        },
        base: null,
        head: step.tip,
      });
    }
    return steps;
  };

  const advance: StackQueue["advance"] = async ({ limitReached, allowed }) => {
    for (;;) {
      let snapshot = await tracker.readQueueSnapshot({ policy });
      const stopped = queueStop(snapshot);
      if (stopped !== null) return { kind: "stop", ...stopped };

      ({ snapshot } = await reconcileLinearSnapshot({
        snapshot,
        tracker,
        target: deps.target,
        readOptions: { policy },
        doneLabel: resolveDoneLabel(deps.config.tracker),
      }));

      const steps = await restackOpenPulls(snapshot);
      if (steps.some((step) => step.status !== "up-to-date" && step.status !== "skipped")) {
        snapshot = await tracker.readQueueSnapshot({ policy });
      }
      stacks = await syncNativeStacks({ registrar: deps.registrar, snapshot });
      // The queue ladder reads stacks from the snapshot, so it must see the ones just written.
      if (stacks.some((stack) => stack.status === "created" || stack.status === "extended")) {
        snapshot = await tracker.readQueueSnapshot({ policy });
      }

      if (limitReached !== undefined) return { kind: "stop", stop: "limit-reached", detail: limitReached };
      const next = await selector.choose(snapshot, steps, allowed);
      if (next === null) return { kind: "stop", stop: "idle", detail: "no queued ticket can run until a person or CI acts" };
      if (!("park" in next)) return { kind: "work", work: next };
      await park({ ticket: next.ticket, ...next.park });
    }
  };

  return { ...selector, advance, restacks, parked, stacks: () => stacks };
};
