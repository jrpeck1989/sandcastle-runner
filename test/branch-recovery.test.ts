import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitBranchResetDeps, resetStaleBranch } from "../src/adapters/branch-recovery.ts";
import { git, gitTry } from "../src/adapters/git.ts";
import { ISOLATED_GIT_ENV } from "../src/adapters/temp-project.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const makeRepo = async (): Promise<string> => {
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-branch-recovery-"));
  tempDirs.push(dir);
  const repo = join(dir, "repo");
  await git(["init", "--quiet", "--initial-branch=main", repo], { cwd: dir, env: ISOLATED_GIT_ENV });
  await git(
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "init"],
    { cwd: repo, env: ISOLATED_GIT_ENV },
  );
  return repo;
};

describe("resetStaleBranch", () => {
  it("removes an orphaned attached worktree, prunes metadata, and deletes the stale branch in a real git repo", async () => {
    const repo = await makeRepo();
    const orphanWt = join(repo, "..", "orphan worktree");
    await git(["worktree", "add", "--quiet", "-b", "factory/issue-7", orphanWt, "main"], {
      cwd: repo,
      env: ISOLATED_GIT_ENV,
    });

    const result = await resetStaleBranch("factory/issue-7", gitBranchResetDeps(repo, ISOLATED_GIT_ENV));
    expect(result.removedWorktrees).toHaveLength(1);
    expect(result.removedWorktrees[0]).toContain("orphan worktree");
    expect(result.prunedWorktrees).toEqual([]);

    const checkBranch = await gitTry(["rev-parse", "--verify", "refs/heads/factory/issue-7"], {
      cwd: repo,
      env: ISOLATED_GIT_ENV,
    });
    expect(checkBranch.code).not.toBe(0);
  });

  it("prunes a missing (prunable) worktree registration before deleting the stale branch", async () => {
    const repo = await makeRepo();
    const missingWt = join(repo, "..", "missing-wt");
    await git(["worktree", "add", "--quiet", "-b", "factory/issue-8", missingWt, "main"], {
      cwd: repo,
      env: ISOLATED_GIT_ENV,
    });
    rmSync(missingWt, { recursive: true, force: true });

    const result = await resetStaleBranch("factory/issue-8", gitBranchResetDeps(repo, ISOLATED_GIT_ENV));
    expect(result.removedWorktrees).toEqual([]);
    expect(result.prunedWorktrees).toHaveLength(1);
    expect(result.prunedWorktrees[0]).toContain("missing-wt");

    const checkBranch = await gitTry(["rev-parse", "--verify", "refs/heads/factory/issue-8"], {
      cwd: repo,
      env: ISOLATED_GIT_ENV,
    });
    expect(checkBranch.code).not.toBe(0);
  });

  it("fails explicitly naming the worktree path if removing an attached worktree fails, without touching git branch -D", async () => {
    const calls: string[][] = [];
    await expect(
      resetStaleBranch("factory/issue-9", {
        run: (args) => {
          calls.push([...args]);
          if (args[0] === "worktree" && args[1] === "list") {
            return Promise.resolve({
              ok: true,
              stdout: "worktree /tmp/stuck-wt\nbranch refs/heads/factory/issue-9\n",
              stderr: "",
            });
          }
          if (args[0] === "worktree" && args[1] === "remove") {
            return Promise.resolve({ ok: false, stdout: "", stderr: "permission denied" });
          }
          return Promise.resolve({ ok: true, stdout: "", stderr: "" });
        },
      }),
    ).rejects.toThrow(/Failed to remove orphaned worktree "\/tmp\/stuck-wt" for branch factory\/issue-9: permission denied/);

    expect(calls.some((args) => args[0] === "branch")).toBe(false);
  });
});
