/**
 * Pure decisions for unpublished commits, quarantine recovery refs, and crash
 * leftover handling in the orchestrator's clone.
 *
 * Rules:
 * - Unpublished commits are never silently discarded.
 * - On `create`, existing local unpublished commits stop the run by default so
 *   a remote branch deleted by a human is never silently resurrected.
 * - Rejected commits (`history-rewritten` or `branch-renamed`) are saved under
 *   unique, non-overwritten quarantine refs so earlier recovery refs are never
 *   clobbered.
 */
import { shortSha } from "./primitives.ts";
import type { PublishResult } from "./publish-plan.ts";

/** Where the orchestrator keeps valid unpublished commits fetched from an agent. */
export const keptRef = (branch: string): string => `refs/factory/unpublished/${branch}`;

export type QuarantineReason = "history-rewritten" | "branch-renamed";

const sanitizeToken = (token: string): string => token.replace(/[^A-Za-z0-9._-]/g, "-").replace(/\.{2,}/g, "-");

/**
 * Builds a unique, non-overwritten quarantine ref path for commits that must be
 * preserved for human recovery without touching the branch or kept ref.
 */
export const quarantineRef = (branch: string, reason: QuarantineReason, uniqueToken: string): string =>
  `refs/factory/quarantine/${branch}/${reason}-${sanitizeToken(uniqueToken)}`;

export interface KeptCommits {
  readonly tip: string;
  /** True when the remote starting commit already contains these commits. */
  readonly onRemote: boolean;
  /** True when these commits contain the remote starting commit. */
  readonly extendsRemote: boolean;
  /** True when the kept commits' base record matches this issue and selected base. */
  readonly recordMatches: boolean;
}

export interface StartFacts {
  readonly branch: string;
  /** Whether the remote already has the issue branch. */
  readonly kind: "create" | "resume";
  /** Remote branch tip on `resume`, or selected base commit on `create`. */
  readonly remoteStart: string;
  readonly kept: KeptCommits | null;
  /**
   * When false (default), local unpublished commits stop a `create` run instead
   * of silently re-pushing a branch a maintainer may have deleted on the remote.
   */
  readonly allowReviveDeletedBranch?: boolean;
}

export type StartPlan =
  | {
      readonly kind: "fresh";
      readonly forgetKept: boolean;
      readonly startTip: string;
      readonly lastKnownRemoteTip: string | null;
      readonly needsBaseRecordCommit: boolean;
    }
  | {
      readonly kind: "carry-forward";
      readonly tip: string;
      readonly startTip: string;
      readonly lastKnownRemoteTip: string | null;
      readonly needsBaseRecordCommit: false;
    }
  | { readonly kind: "stop"; readonly reason: string };

export const planStart = ({
  branch,
  kind,
  remoteStart,
  kept,
  allowReviveDeletedBranch = false,
}: StartFacts): StartPlan => {
  const lastKnownRemoteTip = kind === "create" ? null : remoteStart;
  const needsBaseRecordCommit = kind === "create";

  if (kept === null) {
    return { kind: "fresh", forgetKept: false, startTip: remoteStart, lastKnownRemoteTip, needsBaseRecordCommit };
  }
  if (kept.onRemote) {
    return { kind: "fresh", forgetKept: true, startTip: remoteStart, lastKnownRemoteTip, needsBaseRecordCommit };
  }

  const where = `the orchestrator's clone holds unpublished commits for ${branch} at ${shortSha(kept.tip)} (${keptRef(branch)})`;
  const recover = `Nothing was discarded. Push those commits by hand, or delete that ref to abandon them, then run again`;

  if (kind === "create" && !allowReviveDeletedBranch) {
    return {
      kind: "stop",
      reason: `${branch} does not exist on the remote (it may have been deleted by a maintainer), while ${where}. Refusing to silently resurrect the deleted branch. ${recover}`,
    };
  }
  if (!kept.extendsRemote) {
    const remote = kind === "resume" ? `the remote branch at ${shortSha(remoteStart)}` : `the selected base ${shortSha(remoteStart)}`;
    return { kind: "stop", reason: `${where}, and they do not contain ${remote}. ${recover}` };
  }
  if (!kept.recordMatches) {
    return { kind: "stop", reason: `${where}, and their base record does not match this issue and the base selected now. ${recover}` };
  }
  return { kind: "carry-forward", tip: kept.tip, startTip: kept.tip, lastKnownRemoteTip, needsBaseRecordCommit: false };
};

export type KeepAfterAgentReadInput =
  | { readonly kind: "ok"; readonly tip: string; readonly lastKnownRemoteTip: string | null }
  | { readonly kind: "history-rewritten"; readonly preserveTip: string; readonly lastKnownRemoteTip: string | null }
  | { readonly kind: "branch-renamed"; readonly preserveTip: string | null; readonly lastKnownRemoteTip: string | null };

export type KeepAfterAgentReadDecision =
  | { readonly action: "keep"; readonly tip: string }
  | { readonly action: "quarantine"; readonly reason: QuarantineReason; readonly tip: string }
  | { readonly action: "none" };

/** Decides whether fetched agent commits should be kept, quarantined, or left alone. */
export const decideKeepAfterAgentRead = (input: KeepAfterAgentReadInput): KeepAfterAgentReadDecision => {
  if (input.kind === "ok") {
    return input.tip !== input.lastKnownRemoteTip ? { action: "keep", tip: input.tip } : { action: "none" };
  }
  if (input.kind === "history-rewritten") {
    return { action: "quarantine", reason: "history-rewritten", tip: input.preserveTip };
  }
  if (input.preserveTip !== null) {
    return { action: "quarantine", reason: "branch-renamed", tip: input.preserveTip };
  }
  return { action: "none" };
};

/** True when the remote now holds the commits and the local kept ref may be deleted. */
export const shouldForgetKeptAfterPublish = (result: PublishResult): boolean =>
  result.status === "pushed" || result.status === "up-to-date";

export interface LeftoverFacts {
  /** The tip already kept in the orchestrator's clone, if any. */
  readonly kept: string | null;
  /** The issue branch tip in the directory a dead run left behind. */
  readonly leftover: string;
  readonly keptInLeftover: boolean;
  readonly leftoverInKept: boolean;
}

/** What to do with commits in a directory left behind by a crashed run. */
export type LeftoverPlan = "keep-leftover" | "already-kept" | "stop";

export const planLeftover = ({ kept, keptInLeftover, leftoverInKept }: LeftoverFacts): LeftoverPlan => {
  if (kept === null || keptInLeftover) return "keep-leftover";
  return leftoverInKept ? "already-kept" : "stop";
};
