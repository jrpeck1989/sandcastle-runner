/**
 * Crash-recovery adapter for resetting stale branches that may still have
 * orphaned or prunable git worktrees attached after an interrupted run.
 */
import { planStaleBranchReset } from "../core/worktree-recovery.ts";
import { gitTry } from "./git.ts";

export interface BranchResetCommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface BranchResetDeps {
  readonly run: (args: readonly string[]) => Promise<BranchResetCommandResult>;
}

export interface BranchResetResult {
  readonly removedWorktrees: readonly string[];
  readonly prunedWorktrees: readonly string[];
}

export const gitBranchResetDeps = (
  repoDir: string,
  gitEnv?: Readonly<Record<string, string>>,
): BranchResetDeps => ({
  run: async (args) => {
    const result = await gitTry(args, { cwd: repoDir, ...(gitEnv === undefined ? {} : { env: gitEnv }) });
    return { ok: result.code === 0, stdout: result.stdout, stderr: result.stderr };
  },
});

const failureDetail = (result: BranchResetCommandResult, fallback: string): string =>
  result.stderr.trim() || result.stdout.trim() || fallback;

/**
 * Cleans up any orphaned git worktrees attached to `branch`, prunes stale
 * worktree registrations when needed, and deletes `branch`.
 */
export const resetStaleBranch = async (branch: string, deps: BranchResetDeps): Promise<BranchResetResult> => {
  const listed = await deps.run(["worktree", "list", "--porcelain"]);
  if (!listed.ok) {
    throw new Error(
      `Failed to list git worktrees before resetting branch ${branch}: ${failureDetail(listed, "git worktree list exited non-zero")}`,
    );
  }

  const plan = planStaleBranchReset(listed.stdout, branch);

  for (const worktreePath of plan.removeWorktrees) {
    const removed = await deps.run(["worktree", "remove", "--force", worktreePath]);
    if (!removed.ok) {
      throw new Error(
        `Failed to remove orphaned worktree "${worktreePath}" for branch ${branch}: ${failureDetail(removed, "git worktree remove exited non-zero")}`,
      );
    }
  }

  if (plan.needsPrune) {
    const pruned = await deps.run(["worktree", "prune"]);
    if (!pruned.ok) {
      throw new Error(
        `Failed to prune git worktrees while resetting branch ${branch}: ${failureDetail(pruned, "git worktree prune exited non-zero")}`,
      );
    }
  }

  const deleted = await deps.run(["branch", "-D", branch]);
  if (!deleted.ok) {
    throw new Error(
      `Failed to delete stale branch ${branch}: ${failureDetail(deleted, "git branch -D exited non-zero")}`,
    );
  }

  return {
    removedWorktrees: plan.removeWorktrees,
    prunedWorktrees: plan.pruneWorktrees,
  };
};
