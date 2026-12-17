/**
 * Pure git worktree porcelain parser and stale-branch recovery planner.
 *
 * Parses `git worktree list --porcelain` output and plans the exact sequence
 * of worktree removals and pruning needed before safely deleting a stale
 * zero-commit branch left behind by an interrupted run.
 */

/** One worktree record parsed from `git worktree list --porcelain`. */
export interface WorktreeEntry {
  /** Filesystem path of the worktree checkout. */
  readonly path: string;
  /** Full branch ref checked out in this worktree (e.g. `refs/heads/main`), or `null` when detached or bare. */
  readonly branch: string | null;
  /** True when git marks the registration prunable because its directory is missing. */
  readonly prunable: boolean;
  /** True when the worktree is locked (`locked` or `locked <reason>`). */
  readonly locked: boolean;
  /** True when the entry is a bare repository entry. */
  readonly bare: boolean;
}

export interface StaleBranchResetPlan {
  readonly branch: string;
  /** Existing attached worktrees to remove with `git worktree remove --force`. */
  readonly removeWorktrees: readonly string[];
  /** Already-missing prunable worktree registrations cleared by `git worktree prune`. */
  readonly pruneWorktrees: readonly string[];
  /** True when at least one attached worktree was found and `git worktree prune` should run. */
  readonly needsPrune: boolean;
}

/** Parses `git worktree list --porcelain` output into structured worktree records. */
export const parseWorktreeListPorcelain = (output: string): WorktreeEntry[] => {
  const entries: WorktreeEntry[] = [];
  let current: { path: string; branch: string | null; prunable: boolean; locked: boolean; bare: boolean } | null = null;

  for (const line of output.replace(/\r\n/g, "\n").split("\n")) {
    if (line === "") {
      if (current !== null) {
        entries.push(current);
        current = null;
      }
      continue;
    }

    if (line.startsWith("worktree ")) {
      if (current !== null) entries.push(current);
      current = {
        path: line.slice("worktree ".length),
        branch: null,
        prunable: false,
        locked: false,
        bare: false,
      };
      continue;
    }

    if (current === null) continue;

    if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length);
    } else if (line === "prunable" || line.startsWith("prunable ")) {
      current.prunable = true;
    } else if (line === "locked" || line.startsWith("locked ")) {
      current.locked = true;
    } else if (line === "bare") {
      current.bare = true;
    }
  }

  if (current !== null) entries.push(current);
  return entries;
};

/**
 * Returns every worktree checked out on `branch` (exact ref match, preventing
 * prefix collisions such as `factory/issue-7` vs `factory/issue-70`).
 */
export const findWorktreesForBranch = (porcelainOutput: string, branch: string): WorktreeEntry[] => {
  const targetRef = branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;
  return parseWorktreeListPorcelain(porcelainOutput).filter((entry) => entry.branch === targetRef);
};

/** Pure recovery plan for cleaning up orphaned worktrees before deleting a stale branch. */
export const planStaleBranchReset = (porcelainOutput: string, branch: string): StaleBranchResetPlan => {
  const attached = findWorktreesForBranch(porcelainOutput, branch);
  const removeWorktrees: string[] = [];
  const pruneWorktrees: string[] = [];

  for (const wt of attached) {
    if (wt.prunable) {
      pruneWorktrees.push(wt.path);
    } else {
      removeWorktrees.push(wt.path);
    }
  }

  return {
    branch,
    removeWorktrees,
    pruneWorktrees,
    needsPrune: attached.length > 0,
  };
};
