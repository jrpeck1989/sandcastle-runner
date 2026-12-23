/**
 * Pure branch-selection, base-record verification, merge-forgery rejection,
 * and post-agent branch classification logic.
 *
 * The base of an issue branch is recorded in an empty first commit created by
 * the orchestrator. Later runs read that commit's parents and trailers back
 * from git and reject any branch whose base record was forged via a merge
 * commit, detached from its recorded parent, rewritten, or drifted.
 */
import { formatTicketId, isValidTicketId, type TicketId } from "./dependency-graph.ts";
import { shortSha } from "./primitives.ts";
import { branchForTicket } from "./pull-evidence.ts";

const requireTicketId = (ticketId: TicketId): TicketId => {
  if (!isValidTicketId(ticketId)) throw new Error(`${JSON.stringify(ticketId)} is not a valid ticket ID`);
  return ticketId;
};

/** The branch the runner creates for a ticket. Throws on an ID that is not safe in a branch name. */
export const factoryBranch = (ticketId: TicketId, prefix?: string): string => branchForTicket(requireTicketId(ticketId), prefix);

export interface BaseRef {
  readonly branch: string;
  /** Full 40-character hexadecimal commit hash. */
  readonly sha: string;
}

export interface BaseRecord extends BaseRef {
  readonly ticketId: TicketId;
}

/** One commit inspected along a branch range, including its parent commit SHAs. */
export interface BranchCommit {
  readonly sha: string;
  readonly parents: readonly string[];
  readonly message: string;
}

const TRAILER = { ticketId: "Factory-Issue", branch: "Factory-Base-Branch", sha: "Factory-Base-Commit" } as const;

const subjectFor = (ticketId: TicketId): string => `Start factory work on ${formatTicketId(ticketId)}`;

/** The commit message of the empty base-record commit that starts an issue branch. */
export const baseRecordMessage = (record: BaseRecord): string =>
  [
    subjectFor(requireTicketId(record.ticketId)),
    "",
    "The factory branched from the base below. It stops, and overwrites",
    "nothing, if a later run would choose a different base.",
    "",
    `${TRAILER.ticketId}: ${record.ticketId}`,
    `${TRAILER.branch}: ${record.branch}`,
    `${TRAILER.sha}: ${record.sha}`,
    "",
  ].join("\n");

const TRAILER_LINE = /^[A-Za-z][A-Za-z0-9-]*: \S/;

/**
 * Parses a base record from a commit message, or returns `null` if the message
 * is not a valid base record. Trailers are recognized only in the final
 * paragraph and each required field must appear exactly once.
 */
export const parseBaseRecord = (message: string): BaseRecord | null => {
  const lines = message
    .trimEnd()
    .split("\n")
    .map((line) => line.trimEnd());
  const lastBlank = lines.lastIndexOf("");
  if (lastBlank < 1) return null;
  const trailers = lines.slice(lastBlank + 1);
  if (!trailers.every((line) => TRAILER_LINE.test(line))) return null;
  const field = (name: string): string | null => {
    const values = trailers
      .filter((line) => line.startsWith(`${name}: `))
      .map((line) => line.slice(name.length + 2).trim());
    return values.length === 1 ? (values[0] ?? null) : null;
  };
  const ticketId = field(TRAILER.ticketId);
  const branch = field(TRAILER.branch);
  const sha = field(TRAILER.sha);
  if (ticketId === null || branch === null || sha === null) return null;
  if (!isValidTicketId(ticketId) || !/^[0-9a-f]{40}$/.test(sha) || /\s/.test(branch)) return null;
  if (lines[0] !== subjectFor(ticketId)) return null;
  return { ticketId, branch, sha };
};

/** Single source of truth for comparing two base records. */
export const sameBaseRecord = (a: BaseRecord | null, b: BaseRecord): boolean =>
  a !== null && a.ticketId === b.ticketId && a.branch === b.branch && a.sha === b.sha;

export type BaseRecordAssessment =
  | { readonly status: "valid"; readonly record: BaseRecord }
  | { readonly status: "missing" }
  | { readonly status: "forged"; readonly reason: string };

export interface BaseRecordAssessmentInput {
  readonly base: BaseRef;
  /** First-parent commits in `${base.sha}..${tip}`, oldest first. */
  readonly firstParentCommits: readonly BranchCommit[];
  /** All commits in `${base.sha}..${tip}` across all parents, oldest first. */
  readonly allCommitsAfterBase: readonly BranchCommit[];
  /** True when `base.sha` is an ancestor of the branch tip along any parent path. */
  readonly tipContainsSelectedBase: boolean;
}

/**
 * Verifies the branch's base record commit and rejects merge-commit forgery:
 * 1. The first commit after the base on the first-parent lineage must be a
 *    single-parent commit (never a merge commit or orphan root commit).
 * 2. Its sole direct parent must exactly equal its `Factory-Base-Commit` SHA.
 * 3. No competing direct-child base record on `base.sha` may exist on a merged
 *    side parent (which occurs when a merge commit swaps the first parent to
 *    hide the real base record).
 * 4. If the branch tip contains `base.sha`, the first-parent base record's
 *    direct parent must be `base.sha` (otherwise `base.sha` was pulled in only
 *    through a merge commit's non-first parent).
 */
export const assessBaseRecord = ({
  base,
  firstParentCommits,
  allCommitsAfterBase,
  tipContainsSelectedBase,
}: BaseRecordAssessmentInput): BaseRecordAssessment => {
  const [first] = firstParentCommits;
  if (first === undefined) return { status: "missing" };
  const record = parseBaseRecord(first.message);
  if (record === null) return { status: "missing" };

  if (first.parents.length > 1) {
    return {
      status: "forged",
      reason: `base record commit ${shortSha(first.sha)} is a merge commit with ${first.parents.length} parents, which is forged`,
    };
  }
  if (first.parents.length !== 1) {
    return {
      status: "forged",
      reason: `base record commit ${shortSha(first.sha)} does not have a single parent matching its recorded base`,
    };
  }

  const [directParent] = first.parents;
  if (directParent === undefined || directParent !== record.sha) {
    return {
      status: "forged",
      reason: `base record commit ${shortSha(first.sha)} claims base ${shortSha(record.sha)}, but its direct parent is ${directParent === undefined ? "missing" : shortSha(directParent)}`,
    };
  }

  for (const candidate of allCommitsAfterBase) {
    if (candidate.sha === first.sha) continue;
    const candidateRecord = parseBaseRecord(candidate.message);
    if (
      candidateRecord !== null &&
      candidate.parents.length === 1 &&
      candidate.parents[0] === candidateRecord.sha &&
      candidate.parents[0] === base.sha
    ) {
      return {
        status: "forged",
        reason: `branch contains a competing base record (${shortSha(candidate.sha)}) on a merged side parent, indicating a forged first-parent base record`,
      };
    }
  }

  if (tipContainsSelectedBase && directParent !== base.sha) {
    return {
      status: "forged",
      reason: `selected base ${shortSha(base.sha)} is only reachable via a merge commit's non-first parent while the first-parent record sits on ${shortSha(directParent)}`,
    };
  }

  return { status: "valid", record };
};

/**
 * Convenience reader returning the verified base record from a first-parent
 * commit list when valid, or `null` when missing or structurally invalid.
 */
export const selectBaseRecord = (commits: readonly BranchCommit[]): BaseRecord | null => {
  const [first] = commits;
  if (first === undefined) return null;
  const record = parseBaseRecord(first.message);
  if (record === null) return null;
  if (first.parents.length !== 1 || first.parents[0] !== record.sha) return null;
  return record;
};

/** What git shows about the base and the issue branch after a fresh fetch. */
export interface BranchFacts {
  readonly ticketId: TicketId;
  /** Optional custom branch prefix; defaults to `factory/issue-`. */
  readonly branchPrefix?: string;
  /** The base the queue or caller selected. */
  readonly base: BaseRef;
  /** Where the base branch points on the remote now, or null if absent. */
  readonly baseTip: string | null;
  /** The issue branch on the remote, or null if it has not been created yet. */
  readonly existing: {
    readonly tip: string;
    readonly assessment: BaseRecordAssessment;
    /** Whether the recorded base commit is an ancestor of the branch tip. */
    readonly containsBase: boolean;
  } | null;
}

export type BranchBlockCode =
  | "base-record-forged"
  | "missing-base-record"
  | "wrong-issue-record"
  | "base-drift"
  | "history-rewritten";

export type BranchPlan =
  | { readonly kind: "create"; readonly ticketId: TicketId; readonly branch: string; readonly base: BaseRef }
  | { readonly kind: "resume"; readonly ticketId: TicketId; readonly branch: string; readonly base: BaseRef; readonly tip: string }
  /** Nothing is claimed or changed. A later run can try again. */
  | { readonly kind: "refuse"; readonly reason: string }
  /** The existing branch needs human inspection and is left untouched. */
  | { readonly kind: "block"; readonly branch: string; readonly code: BranchBlockCode; readonly reason: string };

export const planBranch = (facts: BranchFacts): BranchPlan => {
  const { base, baseTip, existing } = facts;
  const branch = factoryBranch(facts.ticketId, facts.branchPrefix);
  if (baseTip === null) {
    return { kind: "refuse", reason: `the base branch ${base.branch} no longer exists on the remote` };
  }
  if (baseTip !== base.sha) {
    return {
      kind: "refuse",
      reason: `the base branch ${base.branch} moved from ${shortSha(base.sha)} to ${shortSha(baseTip)} after it was selected; run again to pick up the new base`,
    };
  }
  if (existing === null) return { kind: "create", ticketId: facts.ticketId, branch, base };

  const block = (code: BranchBlockCode, reason: string): BranchPlan => ({ kind: "block", branch, code, reason });

  if (existing.assessment.status === "forged") {
    return block(
      "base-record-forged",
      `${branch} has a forged or merge-tampered base record: ${existing.assessment.reason}; inspect the branch before reusing it`,
    );
  }
  if (existing.assessment.status === "missing") {
    return block(
      "missing-base-record",
      `${branch} already exists but its first commit after ${base.branch} is not a base record, so the factory did not start it or its history was rewritten; check the branch before any run reuses the name`,
    );
  }

  const { record } = existing.assessment;
  if (record.ticketId !== facts.ticketId) {
    return block(
      "wrong-issue-record",
      `${branch} carries a base record for ${formatTicketId(record.ticketId)}, not ${formatTicketId(facts.ticketId)}`,
    );
  }
  if (record.branch !== base.branch || record.sha !== base.sha) {
    return block(
      "base-drift",
      `${branch} has the recorded base ${record.branch} at ${shortSha(record.sha)}, but the base selected now is ${base.branch} at ${shortSha(base.sha)}; restack the branch onto the new base before resuming`,
    );
  }
  if (!existing.containsBase) {
    return block(
      "history-rewritten",
      `${branch} does not contain its recorded base commit ${shortSha(record.sha)}; its history was rewritten`,
    );
  }
  return { kind: "resume", ticketId: facts.ticketId, branch, base, tip: existing.tip };
};

export interface AgentBranchFacts {
  readonly expectedBranch: string;
  readonly startTip: string;
  /** Commit SHA of `refs/heads/<expectedBranch>` in the agent directory, or null if deleted/renamed. */
  readonly expectedBranchTip: string | null;
  /** Short branch name `HEAD` points to in the agent directory, or null if detached/unborn. */
  readonly headBranch: string | null;
  /** Commit SHA of `HEAD` in the agent directory, or null if unborn/unreadable. */
  readonly headTip: string | null;
  /** True when `startTip` lies on the first-parent ancestry chain of `expectedBranchTip`. */
  readonly keepsStartFirstParent: boolean;
}

export type AgentBranchClassification =
  | { readonly kind: "ok"; readonly tip: string }
  | { readonly kind: "history-rewritten"; readonly tip: string; readonly preserveTip: string }
  | { readonly kind: "branch-renamed"; readonly actualBranch: string | null; readonly preserveTip: string | null };

/**
 * Pure classification of what the agent left in its clone after execution.
 * Detects branch renames/deletions, branch switches with no commits on the
 * expected branch, and first-parent history rewrites (including merge-commit
 * lineage swaps).
 */
export const classifyAgentBranch = (facts: AgentBranchFacts): AgentBranchClassification => {
  const { expectedBranch, startTip, expectedBranchTip, headBranch, headTip, keepsStartFirstParent } = facts;

  if (expectedBranchTip === null) {
    return {
      kind: "branch-renamed",
      actualBranch: headBranch,
      preserveTip: headTip !== null && headTip !== startTip ? headTip : null,
    };
  }

  if (
    expectedBranchTip === startTip &&
    headTip !== null &&
    headTip !== startTip &&
    headBranch !== expectedBranch
  ) {
    return {
      kind: "branch-renamed",
      actualBranch: headBranch,
      preserveTip: headTip,
    };
  }

  if (!keepsStartFirstParent) {
    return {
      kind: "history-rewritten",
      tip: expectedBranchTip,
      preserveTip: expectedBranchTip,
    };
  }

  return { kind: "ok", tip: expectedBranchTip };
};
