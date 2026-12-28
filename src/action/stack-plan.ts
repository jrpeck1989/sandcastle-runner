/**
 * Picks the ticket for a draining Plan & Claim run, by the same rules as the
 * local runner. This job may only read the repository, so it moves no branch:
 * work that needs a restack or a parked ticket is left to the Drain job.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { exportCandidateBundle, gitHttpAuthEnv } from "../adapters/candidate-bundle.ts";
import { createGitRepairStateStore } from "../adapters/git-repair-state-store.ts";
import { createGitRestacker } from "../adapters/git-restack.ts";
import { gitTry } from "../adapters/git.ts";
import { ORCHESTRATOR_GIT_FLAGS } from "../adapters/git-workspace.ts";
import { createGitHubHttpClient } from "../adapters/github-http.ts";
import { createGitHubChangeRequestReader } from "../adapters/github-stacks.ts";
import { validateParentSpecification } from "../core/claim-gate.ts";
import type { CheckpointRecord, CheckpointStore } from "../core/checkpoint.ts";
import type { ResolvedRunnerConfig } from "../core/config-schema.ts";
import type { TicketId } from "../core/dependency-graph.ts";
import type { QueuePolicy, QueueSnapshot, ReadOnlyIssueTracker, TrackedTicket } from "../core/issue-tracker.ts";
import { branchForTicket } from "../core/pull-evidence.ts";
import { cascadeRestack } from "../core/restack.ts";
import type { PlannedStackWork } from "../core/stack-drain.ts";
import { budgetForWork, createStackSelector, queueStop, seedCheckpoint, type StackCandidate, type StackWork } from "../core/stack-queue.ts";

/** No checkpoint outlives a workflow run, so work that was approved but not published is reviewed again. */
export const NO_CHECKPOINTS: CheckpointStore = {
  load: () => Promise.resolve(null),
  save: () => Promise.reject(new Error("checkpoints are not stored between workflow runs")),
  clear: () => Promise.resolve(),
};

/** True when `origin` has the branch. A failed read is an error, so it never looks like a missing branch. */
export const remoteHasBranch = async (repoDir: string, branch: string, gitEnv: Readonly<Record<string, string>>): Promise<boolean> => {
  const found = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`], {
    cwd: repoDir,
    env: gitEnv,
  });
  if (found.code !== 0 && found.code !== 2) throw new Error(`could not read ${branch} from origin: ${found.stderr.trim()}`);
  return found.code === 0;
};

/** Why the ticket's parent issue cannot be used, or null. The local runner passes over such a ticket too. */
export const unusableParent = async (tracker: Pick<ReadOnlyIssueTracker, "readParentSpec">, ticket: TrackedTicket): Promise<string | null> => {
  if (ticket.parentId === null) return null;
  const checked = validateParentSpecification(await tracker.readParentSpec(ticket.parentId));
  return checked.ok ? null : checked.reason;
};

export interface StackPlanOptions {
  readonly cwd: string;
  readonly token: string;
  readonly repo: string;
  readonly config: ResolvedRunnerConfig;
  readonly policy: QueuePolicy;
  readonly policyDigest: string;
  readonly runId: string;
  readonly snapshot: QueueSnapshot;
  readonly tracker: Pick<ReadOnlyIssueTracker, "readParentSpec">;
  /** True when an earlier run's Drain job already restacked and parked everything it could. */
  readonly followUp: boolean;
  readonly fetchFn?: typeof fetch;
}

export type StackPlan =
  | { readonly kind: "none"; readonly reason: string }
  | { readonly kind: "work"; readonly refused: ReadonlyMap<TicketId, string>; readonly work: StackWork; readonly planned: PlannedStackWork; readonly seed: CheckpointRecord | null };

export const planStackWork = async (options: StackPlanOptions): Promise<StackPlan> => {
  const { cwd, token, repo, config, policy, policyDigest, runId, snapshot, tracker, followUp, fetchFn } = options;
  const stopped = queueStop(snapshot);
  if (stopped !== null) return { kind: "none", reason: `Nothing can start: ${stopped.detail}.` };

  const gitEnv = gitHttpAuthEnv(token);
  const reader = createGitRestacker({ repoDir: cwd, gitEnv, readOnly: true });
  const mustMove: string[] = [];
  const selector = createStackSelector({
    config,
    policy,
    repositoryId: repo,
    policyDigest,
    checkpoints: NO_CHECKPOINTS,
    repairStates: createGitRepairStateStore({ repoDir: cwd, gitEnv }),
    changeRequests: createGitHubChangeRequestReader({ repo, client: createGitHubHttpClient(token, fetchFn) }),
    restacker: {
      ...reader,
      restack: async (request) => {
        const outcome = await reader.restack(request);
        if (outcome.status === "failed") mustMove.push(outcome.detail);
        return outcome;
      },
    },
    branchExists: (ticketId) => remoteHasBranch(cwd, branchForTicket(ticketId, policy.branchPrefix), gitEnv),
  });
  const steps = await cascadeRestack({
    snapshot,
    restacker: reader,
    pullBases: { setPullBase: () => Promise.reject(new Error("the Drain job has to do this")) },
    beforePush: () => Promise.resolve(),
  });
  const requested = snapshot.explicit?.id ?? null;
  const unsettled = steps.filter((step) => step.status !== "up-to-date" && step.status !== "skipped");
  // The local runner restacks before it picks a ticket. Here the Drain job does that, then starts a follow-up run.
  if (unsettled.length > 0 && requested === null && !followUp) {
    return { kind: "none", reason: `The Drain job has to restack ${unsettled.map((step) => `PR #${step.pull}`).join(", ")} first.` };
  }
  const blocked = unsettled.find((step) => step.ticketId === requested);
  if (blocked !== undefined) {
    return {
      kind: "none",
      reason: `PR #${blocked.pull} has to be restacked first. Start a run with no ticket, so the Drain job can do it.`,
    };
  }

  let next: StackCandidate;
  const refused = new Map<TicketId, string>();
  try {
    for (;;) {
      next = await selector.choose(snapshot, steps, (ticketId) => !refused.has(ticketId) && (requested === null || ticketId === requested));
      // A ticket a person named is refused later, with an error, instead of being passed over.
      if (next === null || "park" in next || requested !== null) break;
      const reason = await unusableParent(tracker, next.ticket);
      if (reason === null) break;
      refused.set(next.ticket.id, `${next.ticket.displayId}: ${reason}`);
    }
  } catch (error) {
    // A branch without a pull request that has to move first. The Drain job can do that; this job cannot.
    if (mustMove.length === 0) throw error;
    return { kind: "none", reason: `Nothing can start yet: ${mustMove.join("; ")}.` };
  }
  if (next === null) {
    const passedOver = refused.size === 0 ? "" : ` Passed over: ${[...refused.values()].join("; ")}`;
    return { kind: "none", reason: `No queued ticket can run until a person or CI acts.${passedOver}` };
  }
  if ("park" in next) {
    return { kind: "none", reason: `${next.ticket.displayId} needs a person: ${next.park.reason.detail}` };
  }
  const budget = budgetForWork(next, await selector.stateOf(next.ticket.id), config);
  return {
    kind: "work",
    refused,
    work: next,
    planned: {
      reviewId: next.request?.id ?? null,
      headSha: next.head,
      maxFixCycles: budget.maxFixCycles,
      alreadyRun: budget.alreadyRun,
    },
    seed: seedCheckpoint(next, {
      repositoryId: repo,
      branchPrefix: policy.branchPrefix,
      policyDigest,
      runId,
      now: new Date().toISOString(),
      alreadyRun: budget.alreadyRun,
    }),
  };
};

/** Bundles the branch the work continues, so Engineer starts from those commits with no GitHub credential. */
export const exportStartingBranch = async (options: {
  readonly cwd: string;
  readonly branch: string;
  readonly headSha: string;
  readonly outDir: string;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> => {
  const { cwd, branch, headSha, outDir } = options;
  const bundlePath = join(outDir, "candidate.bundle");
  const pinned = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "update-ref", `refs/heads/${branch}`, headSha], { cwd });
  if (pinned.code !== 0) return { ok: false, reason: `Could not point ${branch} at ${headSha}: ${pinned.stderr.trim()}` };
  const exported = await exportCandidateBundle({ originDir: cwd, branch, bundlePath });
  if (exported.ok && exported.headSha === headSha) return { ok: true };
  rmSync(bundlePath, { force: true });
  return { ok: false, reason: exported.ok ? `${branch} moved while it was bundled.` : exported.reason };
};
