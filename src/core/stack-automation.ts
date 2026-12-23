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
import type { ChangeRequestReader } from "./change-requests.ts";
import { computePolicyDigest, type CheckpointStore } from "./checkpoint.ts";
import { runTicket, type RunTicketDeps, type RunTicketResult, type TicketSelector } from "./delivery-engine.ts";
import type { TicketId } from "./dependency-graph.ts";
import { systemClock, type GitHostCheckReporter, type GitHostPublisher } from "./engine-ports.ts";
import type { GitWorkspace } from "./git-workspace-port.ts";
import type { BlockCode } from "./implement-outcome.ts";
import { queuePolicyFromConfig, stagesOfLabels } from "./issue-tracker.ts";
import type { GitHubStackRegistrar, StackRegistration } from "./native-stacks.ts";
import { branchForTicket } from "./pull-evidence.ts";
import { collectRedactableValues } from "./redaction.ts";
import { chargeFixCycles, recordApproved, type RepairStateStore } from "./repair-state.ts";
import type { BranchRestacker, PullBaseEditor, RestackStep } from "./restack.ts";
import {
  budgetForWork,
  createStackQueue,
  seedCheckpoint,
  ticketLimitOf,
  type ParkedTicket,
  type StackAutomationStop,
  type StackWork,
} from "./stack-queue.ts";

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

/** Charges the budget before each fix agent starts, so a crash never gives a cycle back. */
export const chargingFixes = (workspace: GitWorkspace, charge: () => Promise<void>): GitWorkspace => ({
  inspect: (ticketId, base) => workspace.inspect(ticketId, base),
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
  const limit = ticketLimitOf(config);
  const policyDigest = computePolicyDigest({
    config,
    checkCommand: engine.prompt.checkCommand,
    skillsCommit: engine.prompt.skills.commit,
  });
  const queue = createStackQueue({
    config,
    policy,
    repositoryId,
    policyDigest,
    checkpoints,
    repairStates,
    changeRequests: deps.changeRequests,
    restacker: deps.restacker,
    branchExists: async (ticketId, base) => (await engine.workspace.inspect(ticketId, base)).existing !== null,
    tracker,
    target: engine.writer.target,
    registrar: deps.registrar,
    pullBases: deps.pullBases,
    secrets: collectRedactableValues({
      hostEnv: engine.preflight.hostEnv,
      ...(engine.secrets === undefined ? {} : { extraSecrets: engine.secrets }),
    }),
    ...(engine.runUrl === undefined ? {} : { runUrl: engine.runUrl }),
  });
  const { stateOf, updateState } = queue;

  const runs: RunTicketResult[] = [];
  /** Tickets the engine refused in this pass; trying again would refuse again. */
  const refused = new Set<TicketId>();

  const execute = async (work: StackWork): Promise<RunTicketResult> => {
    const { ticket, base, request } = work;
    const runId = `${deps.runId}-${runs.length + 1}`;
    const state = await stateOf(ticket.id);
    const fixBudget = budgetForWork(work, state, config);
    const reviewId = request?.id ?? null;
    const charge = (): Promise<void> => updateState(ticket.id, (current) => chargeFixCycles(current, reviewId, 1));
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

    const seed = seedCheckpoint(work, {
      repositoryId,
      branchPrefix: policy.branchPrefix,
      policyDigest,
      runId,
      now: clock.nowIso(),
      alreadyRun: fixBudget.alreadyRun,
    });
    if (seed !== null) await checkpoints.save(seed);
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
      await updateState(ticket.id, (current) => recordApproved(current, reviewId));
      await deps.restacker.savePublished(branchForTicket(ticket.id, policy.branchPrefix), result.head);
    } else if (result.outcome === "blocked") {
      await updateState(ticket.id, (current) => ({
        ...current,
        parked: {
          reviewId,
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
    restacks: queue.restacks,
    parked: queue.parked,
    stacks: queue.stacks(),
  });

  try {
    for (;;) {
      const next = await queue.advance({
        ...(runs.length >= limit ? { limitReached: `this pass may run ${limit} ticket(s); run again to continue` } : {}),
        allowed: (ticketId) => !refused.has(ticketId),
      });
      if (next.kind === "stop") return finished(next.stop, next.detail);

      const result = await execute(next.work);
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
