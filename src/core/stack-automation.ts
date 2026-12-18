/**
 * Opt-in queue driver for `stack.mode: "github-native"`.
 *
 * One pass repeats these steps until nothing is left or a limit is reached:
 *   1. Restack open runner PRs whose base moved, parents first.
 *   2. Register stacked PRs with GitHub Native Stacks, within the caps.
 *   3. Run one ticket through the delivery engine: a formal human change
 *      request first, then work that must be reviewed again (restacked or
 *      handed back), then the next unblocked ticket.
 *
 * It never merges a PR: none of its ports can. Every other stack mode returns
 * before any I/O.
 *
 * Pure core module: all I/O goes through injected ports.
 */
import { errorMessage } from "./bounded-sandbox.ts";
import {
  findingsOfChangeRequest,
  nextChangeRequest,
  type ChangeRequestReader,
} from "./change-requests.ts";
import {
  CHECKPOINT_SCHEMA_VERSION,
  computePolicyDigest,
  evaluateCheckpointResume,
  type CheckpointRecord,
  type CheckpointStore,
} from "./checkpoint.ts";
import { parseNumericIssueId, runTicket, type FixBudget, type RunTicketDeps, type RunTicketResult, type TicketSelector } from "./delivery-engine.ts";
import { compareTicketIds, type TicketId } from "./dependency-graph.ts";
import { systemClock, type GitHostCheckReporter, type GitHostPublisher } from "./engine-ports.ts";
import type { GitWorkspace } from "./git-workspace-port.ts";
import { renderHandover } from "./implement-handover.ts";
import type { BlockCode, BlockReason } from "./implement-outcome.ts";
import type { BaseRef } from "./issue-branch.ts";
import { ACTIVE_TICKET_STAGES, queuePolicyFromConfig, stagesOfLabels, type QueueSnapshot, type TrackedTicket } from "./issue-tracker.ts";
import { openRunnerPulls, syncNativeStacks, type GitHubStackRegistrar, type StackRegistration } from "./native-stacks.ts";
import { branchForTicket, type PullRequestRecord, type PullReview } from "./pull-evidence.ts";
import { previewQueue } from "./queue-preview.ts";
import { collectRedactableValues } from "./redaction.ts";
import {
  budgetOf,
  emptyRepairState,
  isSameWork,
  recordRestack,
  withBudget,
  type ParkedWork,
  type RepairState,
  type RepairStateStore,
} from "./repair-state.ts";
import { cascadeRestack, type BranchRestacker, type PullBaseEditor, type RestackStep } from "./restack.ts";
import type { ReviewFinding } from "./review-verdict.ts";

export const DEFAULT_CHANGE_REQUEST_FIX_CYCLES = 2;
export const DEFAULT_TICKETS_PER_DRAIN = 10;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Everything the delivery engine needs except the parts this module decides for each ticket. */
export type StackAutomationEngineDeps = DistributiveOmit<
  RunTicketDeps,
  | "ticketId"
  | "baseOverride"
  | "selectTicket"
  | "fixBudget"
  | "checkpoints"
  | "publisher"
  | "checkReporter"
  | "runId"
  | "stopAfterVerify"
  | "stopAfterReview"
>;

export interface StackAutomationDeps {
  readonly engine: StackAutomationEngineDeps;
  readonly checkpoints: CheckpointStore;
  readonly repairStates: RepairStateStore;
  readonly publisher: GitHostPublisher;
  readonly checkReporter: GitHostCheckReporter;
  readonly registrar: GitHubStackRegistrar;
  readonly pullBases: PullBaseEditor;
  readonly changeRequests: ChangeRequestReader;
  readonly restacker: BranchRestacker;
  /** Prefix for the run ID of each engine run in this pass. */
  readonly runId: string;
}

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

export type StackAutomationResult =
  | { readonly status: "disabled" }
  | {
      readonly status: "finished";
      readonly stop: StackAutomationStop;
      readonly detail: string;
      /** Engine runs, in order. */
      readonly runs: readonly RunTicketResult[];
      /** Branches moved, or that could not be moved, in order. */
      readonly restacks: readonly RestackStep[];
      /** Tickets parked without an engine run. */
      readonly parked: readonly ParkedTicket[];
      /** Outcome of the last native stack registration pass. */
      readonly stacks: readonly StackRegistration[];
    };

/** Failures of the runner's host rather than of the ticket. */
const HOST_FAULTS: ReadonlySet<BlockCode> = new Set(["sandbox-failure", "push-refused", "remote-unreachable", "orchestrator-error"]);
const EXHAUSTED: ReadonlySet<BlockCode> = new Set(["review-exhausted", "change-request-exhausted"]);

type Resume =
  /** Fix these findings first, then review. */
  | { readonly kind: "fix-first"; readonly findings: readonly ReviewFinding[] }
  /** Re-run the checks, then review the commits as they are, with no implementer run. */
  | { readonly kind: "review-first"; readonly findings: readonly ReviewFinding[] }
  /** Let the engine decide from its own checkpoint. */
  | { readonly kind: "engine" };

interface Work {
  readonly ticket: TrackedTicket;
  readonly base: BaseRef;
  readonly head: string | null;
  /** The change request being answered, or null when the ticket's ordinary budget applies. */
  readonly request: PullReview | null;
  readonly resume: Resume;
}

type Candidate = Work | { readonly ticket: TrackedTicket; readonly park: Omit<ParkInput, "ticket"> } | null;

interface ParkInput {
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

/** Charges the budget before each fix agent starts, so a crash never gives a cycle back. */
const chargingFixes = (workspace: GitWorkspace, charge: () => Promise<void>): GitWorkspace => ({
  inspect: (issue, base) => workspace.inspect(issue, base),
  open: async (plan) => {
    const session = await workspace.open(plan);
    return {
      ...session,
      runAgent: async (request) => {
        if (request.mode === "fix") await charge();
        return session.runAgent(request);
      },
    };
  },
});

export const runStackAutomation = async (deps: StackAutomationDeps): Promise<StackAutomationResult> => {
  const { engine, checkpoints, repairStates } = deps;
  const { config, repositoryId, tracker } = engine;
  const policy = engine.queuePolicy ?? queuePolicyFromConfig(config);
  if (policy.stackMode !== "github-native") return { status: "disabled" };

  const vocab = policy.labels;
  const clock = engine.clock ?? systemClock();
  const limit = config.stack.autoDrain ? (config.stack.maxTicketsPerDrain ?? DEFAULT_TICKETS_PER_DRAIN) : 1;
  const maxRequestCycles = config.stack.maxChangeRequestFixCycles ?? DEFAULT_CHANGE_REQUEST_FIX_CYCLES;
  const policyDigest = computePolicyDigest({
    config,
    checkCommand: engine.prompt.checkCommand,
    skillsCommit: engine.prompt.skills.commit,
  });

  const runs: RunTicketResult[] = [];
  const restacks: RestackStep[] = [];
  const parked: ParkedTicket[] = [];
  /** Tickets the engine refused in this pass; trying again would refuse again. */
  const refused = new Set<TicketId>();
  let stacks: readonly StackRegistration[] = [];

  const stateOf = async (ticketId: TicketId): Promise<RepairState> =>
    (await repairStates.load(repositoryId, ticketId)) ?? emptyRepairState(repositoryId, ticketId);
  const updateState = async (ticketId: TicketId, change: (state: RepairState) => RepairState): Promise<void> =>
    repairStates.save(change(await stateOf(ticketId)));

  const park = async ({ ticket, reason, base, head, reviewId = null, findings = [] }: ParkInput): Promise<void> => {
    await updateState(ticket.id, (state) => ({
      ...state,
      parked: { reviewId, headSha: head, codes: [reason.code], checkPassed: state.parked?.checkPassed ?? false, findings },
    }));
    await engine.writer.target.setStage(ticket.id, "blocked");
    const handover = renderHandover(
      {
        outcome: "blocked",
        ticketId: ticket.id,
        displayId: ticket.displayId,
        issue: parseNumericIssueId(ticket.id) ?? 0,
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
        secrets: collectRedactableValues({
          hostEnv: engine.preflight.hostEnv,
          ...(engine.secrets === undefined ? {} : { extraSecrets: engine.secrets }),
        }),
        labels: vocab,
        ...(engine.runUrl === undefined ? {} : { runUrl: engine.runUrl }),
      },
    );
    await engine.writer.target.postHandover(ticket.id, handover);
    parked.push({ ticketId: ticket.id, reason });
  };

  const beforePush = async (ticketId: TicketId, move: { readonly oldTip: string; readonly newTip: string }): Promise<void> => {
    await updateState(ticketId, (state) => recordRestack(state, move));
    // The saved approval was for the old base, so it must not be reused.
    await checkpoints.clear(repositoryId, ticketId);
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

  const repark = (item: { readonly ticket: TrackedTicket; readonly base: BaseRef; readonly head: string }, was: ParkedWork, used: string): Candidate => ({
    ticket: item.ticket,
    park: {
      reason: {
        code: was.reviewId === null ? "review-exhausted" : "change-request-exhausted",
        detail: `${used} Handing the ticket back does not reset it, and the branch has not changed since. Push commits that resolve the findings below, then hand it back.`,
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
  const repairOf = async (item: OpenPull): Promise<Candidate> => {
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
      return { ticket, base, head, request, resume: { kind, findings: unresolved.length > 0 ? unresolved : findings } };
    }

    if (!handedBack && !state.needsReview) return null;
    const spent = state.ordinaryFixCycles >= config.maxFixCycles ? stillExhausted(state, null, head) : null;
    if (spent !== null) {
      return repark(item, spent, `The review loop already used its ${state.ordinaryFixCycles} fix cycle(s).`);
    }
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
      return { ticket, base, head, request: null, resume: { kind: "engine" } };
    }
    return { ticket, base, head, request: null, resume: { kind: "review-first", findings: parkedFor(state, null)?.findings ?? [] } };
  };

  /** Picks the next repair: change requests first, and never above a PR that still needs work itself. */
  const nextRepair = async (snapshot: QueueSnapshot, steps: readonly RestackStep[]): Promise<Candidate> => {
    const tickets = new Map(snapshot.tickets.map((ticket) => [ticket.id, ticket]));
    const pulls = openRunnerPulls(snapshot);
    const unsettled = new Set<string>();
    let firstOther: Candidate = null;
    for (const step of steps) {
      const ticket = tickets.get(step.ticketId);
      const pull = pulls.find((candidate) => candidate.number === step.pull);
      if ((step.status !== "up-to-date" && step.status !== "restacked") || ticket === undefined || pull === undefined) continue;
      const found = refused.has(ticket.id) ? null : await repairOf({ ticket, pull, base: step.base, head: step.tip });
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
  const nextStart = async (snapshot: QueueSnapshot): Promise<Candidate> => {
    const preview = previewQueue(snapshot);
    const stackAge = (label: string | null): number => {
      const index = preview.stacks?.findIndex((stack) => stack.label === label) ?? -1;
      return index < 0 ? Number.MAX_SAFE_INTEGER : index;
    };
    const starts = preview.order
      .flatMap(({ id, verdict }) =>
        verdict.kind === "eligible" && verdict.action.kind === "start" && !refused.has(id) ? [{ id, base: verdict.action.base }] : [],
      )
      .sort((a, b) => stackAge(a.base.stack) - stackAge(b.base.stack) || compareTicketIds(a.id, b.id));
    const [start] = starts;
    const ticket = snapshot.tickets.find((candidate) => candidate.id === start?.id);
    const issue = start === undefined ? null : parseNumericIssueId(start.id);
    if (start === undefined || ticket === undefined || issue === null) return null;

    let base: BaseRef = { branch: start.base.branch, sha: start.base.sha };
    const existing = (await engine.workspace.inspect(issue, base)).existing;
    if (existing === null) return { ticket, base, head: null, request: null, resume: { kind: "engine" } };

    // An earlier run left a branch without a PR. Bring it onto the base chosen now before resuming it.
    const branch = branchForTicket(ticket.id, policy.branchPrefix);
    const before = await stateOf(ticket.id);
    const moved = await deps.restacker.restack({
      issue,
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

  /** Gives the engine a checkpoint that starts it at the right stage. */
  const seed = async (work: Work, runId: string, alreadyRun: number): Promise<void> => {
    const { ticket, base, head, resume } = work;
    if (resume.kind === "engine" || head === null) return;
    const fixFirst = resume.kind === "fix-first";
    const record: CheckpointRecord = {
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      repositoryId,
      ticketId: ticket.id,
      branch: branchForTicket(ticket.id, policy.branchPrefix),
      baseBranch: base.branch,
      baseSha: base.sha,
      headSha: head,
      policyDigest,
      stage: fixFirst ? "reviewed" : "fixed",
      round: 0,
      runId,
      attempt: 1,
      updatedAt: clock.nowIso(),
      ...(fixFirst ? { checkStatus: "passed" as const } : {}),
      reviewState: {
        reviewRound: 0,
        fixCyclesRun: alreadyRun,
        outstandingFindings: resume.findings,
        allFindingIds: resume.findings.map((finding) => finding.id),
        rounds: [],
      },
    };
    await checkpoints.save(record);
  };

  const execute = async (work: Work): Promise<RunTicketResult> => {
    const { ticket, base, request } = work;
    const runId = `${deps.runId}-${runs.length + 1}`;
    const state = await stateOf(ticket.id);
    const alreadyRun = request === null ? state.ordinaryFixCycles : budgetOf(state, request.id).fixCyclesRun;
    const unchanged = "Handing the ticket back does not reset this budget: push commits that resolve the findings first.";
    const fixBudget: FixBudget =
      request === null
        ? { maxFixCycles: config.maxFixCycles, alreadyRun, exhaustedCode: "review-exhausted", exhaustedAdvice: unchanged }
        : {
            maxFixCycles: maxRequestCycles,
            alreadyRun,
            exhaustedCode: "change-request-exhausted",
            exhaustedAdvice: `This budget belongs to formal change request ${request.id}. ${unchanged} A new formal review gets its own budget.`,
          };
    const charge = (): Promise<void> =>
      updateState(ticket.id, (current) => {
        if (request === null) return { ...current, ordinaryFixCycles: current.ordinaryFixCycles + 1 };
        const budget = budgetOf(current, request.id);
        return withBudget(current, { ...budget, fixCyclesRun: budget.fixCyclesRun + 1 });
      });
    /** The engine re-reads the queue before it claims, so a label a human changed meanwhile still wins. */
    const selectTicket: TicketSelector = (snapshot, ticketId) => {
      const current = snapshot.tickets.find((candidate) => candidate.id === ticketId);
      if (current === undefined) return { ok: false, reason: `${ticket.displayId} is no longer in the tracker listing` };
      const stages = stagesOfLabels(current.labels, vocab).filter((stage) => stage !== "awaiting-human");
      const queued = current.labels.includes(vocab.run) && current.labels.includes(vocab.readyForAgent);
      if (current.state !== "open" || !queued || stages.length > 0) {
        return { ok: false, reason: `${ticket.displayId} changed while its run was being prepared` };
      }
      return { ok: true, ticket: current, base };
    };

    await seed(work, runId, alreadyRun);
    const runDeps: RunTicketDeps = {
      ...engine,
      ticketId: ticket.id,
      workspace: chargingFixes(engine.workspace, charge),
      checkpoints,
      publisher: deps.publisher,
      checkReporter: deps.checkReporter,
      queuePolicy: policy,
      selectTicket,
      fixBudget,
      runId,
    };
    const first = await runTicket(runDeps);
    // The PR is published but its approval check is not. One more try reports it without any model call.
    const result = first.outcome === "published" && first.next === "retry-report" ? await runTicket(runDeps) : first;

    if (result.outcome === "published") {
      await updateState(ticket.id, (current) => {
        const done: RepairState = { ...current, parked: null, needsReview: false };
        return request === null ? { ...done, ordinaryFixCycles: 0 } : withBudget(done, { ...budgetOf(done, request.id), addressed: true });
      });
    } else if (result.outcome === "blocked") {
      await updateState(ticket.id, (current) => ({
        ...current,
        parked: {
          reviewId: request?.id ?? null,
          headSha: result.head,
          codes: result.reasons.map((reason) => reason.code),
          checkPassed: result.check?.status === "passed",
          findings: result.remainingFindings ?? [],
        },
      }));
    }
    return result;
  };

  const finished = (stop: StackAutomationStop, detail: string): StackAutomationResult => ({
    status: "finished",
    stop,
    detail,
    runs,
    restacks,
    parked,
    stacks,
  });

  try {
    for (;;) {
      let snapshot = await tracker.readQueueSnapshot({ policy });
      for (const [name, evidence] of [["default branch", snapshot.defaultBranch], ["pull requests", snapshot.pulls]] as const) {
        if (evidence.status === "missing") return finished("evidence-missing", `the ${name} could not be read: ${evidence.reason}`);
      }
      const active = snapshot.tickets.find(
        (ticket) => ticket.state === "open" && stagesOfLabels(ticket.labels, vocab).some((stage) => ACTIVE_TICKET_STAGES.includes(stage)),
      );
      if (active !== undefined) {
        return finished("ticket-active", `${active.displayId} is owned by another run; if none is running, remove its stage label to hand it back`);
      }

      const steps = await restackOpenPulls(snapshot);
      if (steps.some((step) => step.status !== "up-to-date" && step.status !== "skipped")) {
        snapshot = await tracker.readQueueSnapshot({ policy });
      }
      stacks = await syncNativeStacks({ registrar: deps.registrar, snapshot });
      // The queue ladder reads stacks from the snapshot, so it must see the ones just written.
      if (stacks.some((stack) => stack.status === "created" || stack.status === "extended")) {
        snapshot = await tracker.readQueueSnapshot({ policy });
      }

      if (runs.length >= limit) {
        return finished("limit-reached", `this pass may run ${limit} ticket(s); run again to continue`);
      }
      const next = (await nextRepair(snapshot, steps)) ?? (await nextStart(snapshot));
      if (next === null) return finished("idle", "no queued ticket can run until a person or CI acts");
      if ("park" in next) {
        await park({ ticket: next.ticket, ...next.park });
        continue;
      }

      const result = await execute(next);
      runs.push(result);
      if (result.outcome === "refused") {
        if (result.stage === "preflight" || result.stage === "authorisation") return finished("host-fault", result.reasons.join("; "));
        refused.add(result.ticketId);
      }
      const fault = result.outcome === "blocked" ? result.reasons.find((reason) => HOST_FAULTS.has(reason.code)) : undefined;
      if (fault !== undefined) return finished("host-fault", `${fault.code}: ${fault.detail}`);
      if (result.outcome === "published" && result.next === "retry-report") {
        return finished("host-fault", `the approval check for ${result.displayId} could not be reported`);
      }
    }
  } catch (error) {
    return finished("host-fault", errorMessage(error));
  }
};
