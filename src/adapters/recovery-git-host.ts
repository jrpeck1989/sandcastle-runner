/** `GitHost` that saves recovery branches with a plain, non-force `git push` from a trusted clone. */
import type { GitHost } from "../core/engine-ports.ts";
import { gitTry, type GitOptions } from "./git.ts";

export interface RecoveryGitHostOptions {
  /** The orchestrator's own clone. Never an agent's clone. */
  readonly repoDir: string;
  readonly gitEnv?: Readonly<Record<string, string>>;
}

/** Saves recovery branches to `origin` without ever overwriting a branch or touching the default branch. */
export const createRecoveryGitHost = ({ repoDir, gitEnv }: RecoveryGitHostOptions): GitHost => {
  const inRepo: GitOptions = { cwd: repoDir, ...(gitEnv === undefined ? {} : { env: gitEnv }) };
  return {
    saveRecoveryBranch: async ({ recoveryBranch, commitSha, defaultBranch }) => {
      if (recoveryBranch === defaultBranch || recoveryBranch === `refs/heads/${defaultBranch}`) {
        return { ok: false, detail: `refused to write recovery branch onto default branch "${defaultBranch}"` };
      }
      const targetRef = recoveryBranch.startsWith("refs/heads/") ? recoveryBranch : `refs/heads/${recoveryBranch}`;
      // Non-force push after checking the ref is free: never overwrites an existing branch.
      const existing = await gitTry(["ls-remote", "origin", targetRef], inRepo);
      if (existing.code === 0 && existing.stdout.trim() !== "") {
        return { ok: false, detail: `recovery ref "${targetRef}" already exists` };
      }
      const pushed = await gitTry(["-c", "core.hooksPath=/dev/null", "push", "origin", `${commitSha}:${targetRef}`], inRepo);
      if (pushed.code !== 0) {
        return { ok: false, detail: pushed.stderr.trim() || `git push exited with ${String(pushed.code)}` };
      }
      return { ok: true, recoveryRef: targetRef };
    },
  };
};
