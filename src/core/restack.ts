/**
 * Cascading restack recovery for dependent runner branches.
 *
 * When a parent branch advances or merges, its children are replayed onto the
 * new parent commit in parent-first order. A conflict stops that stack and
 * leaves every branch above it untouched, so no commit is ever dropped.
 *
 * Pure core module: git runs behind the `BranchRestacker` port.
 */
import { errorMessage } from "./bounded-sandbox.ts";
import { parseNumericIssueId } from "./delivery-engine.ts";
import type { TicketId } from "./dependency-graph.ts";
import type { BaseRef } from "./issue-branch.ts";
import { stagesOfLabels, type LabelVocabulary, type QueueSnapshot, type TrackedTicket } from "./issue-tracker.ts";
import { openRunnerPulls } from "./native-stacks.ts";
import { ticketIdOfBranch, type PullRequestRecord } from "./pull-evidence.ts";

export interface RestackMove {
  readonly oldTip: string;
  readonly newTip: string;
  /** Set when GitHub rebased the branch: the published head that `oldTip` was proven to hold the same work as. */
  readonly publishedTip?: string;
}

export interface RestackRequest {
  readonly issue: number;
  readonly branch: string;
  /** The branch this one should sit on now. */
  readonly baseBranch: string;
  /**
   * Accept a branch with no readable base record that is not provably the
   * runner's own published work. Only for a branch a human rewrote and then
   * explicitly handed back.
   */
  readonly adoptUnrecorded: boolean;
  /** Called once a clean replay exists, right before it is pushed, so the caller can record its intent first. */
  readonly beforePush?: (move: RestackMove) => Promise<void>;
}

export type RestackResult =
  | { readonly status: "up-to-date"; readonly tip: string; readonly baseSha: string }
  | {
      readonly status: "restacked";
      readonly oldTip: string;
      readonly newTip: string;
      readonly baseSha: string;
      /** Remote branch that still holds the commits from before the restack. */
      readonly recoveryBranch: string;
    }
  /** Replaying `commit` conflicted. Nothing was pushed. */
  | { readonly status: "conflict"; readonly tip: string; readonly commit: string; readonly files: readonly string[]; readonly detail: string }
  /** The branch cannot be replayed safely. Nothing was pushed. */
  | { readonly status: "refused"; readonly tip: string | null; readonly detail: string }
  /** Somebody pushed at the same time, or git could not reach the remote. A later pass can try again. */
  | { readonly status: "failed"; readonly detail: string };

export interface BranchRestacker {
  /** Saves the head just published for a branch, so that it can still be recognised after GitHub rebases it. */
  savePublished(branch: string, headSha: string): Promise<void>;
  restack(request: RestackRequest): Promise<RestackResult>;
}

/** Changes which branch an open PR targets. */
export interface PullBaseEditor {
  setPullBase(pullNumber: number, baseBranch: string): Promise<void>;
}

interface StepTarget {
  readonly ticketId: TicketId;
  readonly pull: number;
  readonly branch: string;
}

export type RestackStep = StepTarget &
  (
    | { readonly status: "up-to-date"; readonly base: BaseRef; readonly tip: string }
    | { readonly status: "restacked"; readonly base: BaseRef; readonly oldTip: string; readonly tip: string; readonly recoveryBranch: string }
    /** A human has to resolve the branch. Every PR above it is skipped. */
    | { readonly status: "conflict" | "refused"; readonly tip: string | null; readonly detail: string }
    | { readonly status: "failed" | "skipped"; readonly detail: string }
  );

interface PlannedPull {
  readonly pull: PullRequestRecord;
  readonly ticketId: TicketId;
  /** The runner PR directly below, or null when this one sits on the default branch. */
  readonly parent: number | null;
  /** The branch to sit on now, or why it cannot be decided. */
  readonly base: { readonly branch: string } | { readonly problem: string };
}

/** Orders open runner PRs parents first and resolves the branch each one should sit on now. */
const planCascade = (snapshot: QueueSnapshot, defaultBranch: string): readonly PlannedPull[] => {
  const open = openRunnerPulls(snapshot);
  const openByHead = new Map(open.map((pr) => [pr.headRef, pr]));
  const scope = snapshot.scope.toLowerCase();
  const mergedByHead = new Map(
    (snapshot.pulls.status === "loaded" ? [...snapshot.pulls.value] : [])
      .filter((pr) => pr.merged && pr.headRepo?.toLowerCase() === scope)
      .sort((a, b) => a.number - b.number)
      .map((pr) => [pr.headRef, pr]),
  );

  /** Follows merged parents down to the branch that now holds their commits. */
  const resolve = (branch: string, seen: ReadonlySet<string>): PlannedPull["base"] => {
    if (branch === defaultBranch || openByHead.has(branch)) return { branch };
    const merged = mergedByHead.get(branch);
    if (merged === undefined || seen.has(branch)) {
      return { problem: `its base ${branch} is neither ${defaultBranch} nor the branch of an open or merged PR in this repository` };
    }
    return resolve(merged.baseRef, new Set([...seen, branch]));
  };

  const planned = open.flatMap((pull): PlannedPull[] => {
    const ticketId = ticketIdOfBranch(pull.headRef, snapshot.policy.branchPrefix);
    if (ticketId === null) return [];
    const base = resolve(pull.baseRef, new Set());
    const parent = "branch" in base ? (openByHead.get(base.branch)?.number ?? null) : null;
    return [{ pull, ticketId, parent, base }];
  });

  const ordered: PlannedPull[] = [];
  const placed = new Set<number>();
  let waiting = [...planned].sort((a, b) => a.pull.number - b.pull.number);
  while (waiting.length > 0) {
    const ready = waiting.filter((item) => item.parent === null || placed.has(item.parent));
    if (ready.length === 0) {
      ordered.push(...waiting.map((item) => ({ ...item, parent: null, base: { problem: "its base branches form a loop" } })));
      break;
    }
    for (const item of ready) placed.add(item.pull.number);
    ordered.push(...ready);
    waiting = waiting.filter((item) => !placed.has(item.pull.number));
  }
  return ordered;
};

/** Why the runner must leave a ticket's branch alone, or null when it owns the ticket. */
const notOurs = (ticket: TrackedTicket | undefined, openPulls: number, vocab: LabelVocabulary): string | null => {
  if (ticket === undefined) return "its ticket was not in the tracker listing";
  if (ticket.state !== "open") return `${ticket.displayId} is closed`;
  if (openPulls > 1) return `${ticket.displayId} has ${openPulls} open runner PRs`;
  const missing = [vocab.run, vocab.readyForAgent].filter((label) => !ticket.labels.includes(label));
  if (missing.length > 0) return `${ticket.displayId} is not labelled ${missing.join(" or ")}`;
  const held = [vocab.blocked, vocab.readyForHuman, ...vocab.notReady].find((label) => ticket.labels.includes(label));
  return held === undefined ? null : `${ticket.displayId} is labelled ${held}`;
};

export interface CascadeRestackOptions {
  readonly snapshot: QueueSnapshot;
  readonly restacker: BranchRestacker;
  readonly pullBases: PullBaseEditor;
  /** Records the move before it is pushed, so a crash cannot leave a stale approval in use. */
  readonly beforePush: (ticketId: TicketId, move: RestackMove) => Promise<void>;
}

/**
 * Brings every open runner PR back onto its base's current commit, parents
 * first. A PR that cannot be moved stops its own stack only, and every PR above
 * it is left exactly as it was.
 */
export const cascadeRestack = async (options: CascadeRestackOptions): Promise<readonly RestackStep[]> => {
  const { snapshot, restacker, pullBases, beforePush } = options;
  if (snapshot.defaultBranch.status === "missing" || snapshot.pulls.status === "missing") return [];
  const vocab = snapshot.policy.labels;
  const tickets = new Map(snapshot.tickets.map((ticket) => [ticket.id, ticket]));
  const plan = planCascade(snapshot, snapshot.defaultBranch.value.name);
  const moved = new Map<number, boolean>();
  const steps: RestackStep[] = [];

  for (const { pull, ticketId, parent, base } of plan) {
    const target: StepTarget = { ticketId, pull: pull.number, branch: pull.headRef };
    const ticket = tickets.get(ticketId);
    const issue = parseNumericIssueId(ticketId);
    const problem =
      ("problem" in base ? base.problem : null) ??
      (parent !== null && moved.get(parent) !== true ? `PR #${parent} below it is not settled` : null) ??
      notOurs(ticket, plan.filter((other) => other.ticketId === ticketId).length, vocab) ??
      (issue === null ? `ticket ${ticketId} has no issue number` : null);
    if (problem !== null || "problem" in base || ticket === undefined || issue === null) {
      steps.push({ ...target, status: "skipped", detail: problem ?? "" });
      continue;
    }

    const result = await restacker.restack({
      issue,
      branch: pull.headRef,
      baseBranch: base.branch,
      // No stage label means a human removed `factory:blocked` and handed the branch back.
      adoptUnrecorded: stagesOfLabels(ticket.labels, vocab).length === 0,
      beforePush: (move) => beforePush(ticketId, move),
    });
    if (result.status !== "up-to-date" && result.status !== "restacked") {
      steps.push({ ...target, ...result });
      continue;
    }
    if (pull.baseRef !== base.branch) {
      try {
        await pullBases.setPullBase(pull.number, base.branch);
      } catch (error) {
        steps.push({ ...target, status: "failed", detail: `PR #${pull.number} could not be pointed at ${base.branch}: ${errorMessage(error)}` });
        continue;
      }
    }
    moved.set(pull.number, true);
    const settled: BaseRef = { branch: base.branch, sha: result.baseSha };
    steps.push(
      result.status === "up-to-date"
        ? { ...target, status: "up-to-date", base: settled, tip: result.tip }
        : { ...target, status: "restacked", base: settled, oldTip: result.oldTip, tip: result.newTip, recoveryBranch: result.recoveryBranch },
    );
  }
  return steps;
};
