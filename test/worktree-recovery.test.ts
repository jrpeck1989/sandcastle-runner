import { describe, expect, it } from "vitest";
import {
  findWorktreesForBranch,
  parseWorktreeListPorcelain,
  planStaleBranchReset,
} from "../src/core/worktree-recovery.ts";

describe("parseWorktreeListPorcelain and findWorktreesForBranch", () => {
  it("parses normal, spaces-in-path, detached, bare, locked, and prunable entries across CRLF lines", () => {
    const porcelain = [
      "worktree /repo/main",
      "HEAD 1111111111111111111111111111111111111111",
      "branch refs/heads/main",
      "",
      "worktree /tmp/my worktrees/issue 7",
      "HEAD 2222222222222222222222222222222222222222",
      "branch refs/heads/factory/issue-7",
      "locked reason text",
      "",
      "worktree /tmp/missing/issue-7-old",
      "HEAD 3333333333333333333333333333333333333333",
      "branch refs/heads/factory/issue-7",
      "prunable gitdir file points to non-existent location",
      "",
      "worktree /tmp/detached",
      "HEAD 4444444444444444444444444444444444444444",
      "detached",
      "",
      "worktree /tmp/bare.git",
      "bare",
      "",
      "worktree /tmp/issue-70",
      "HEAD 5555555555555555555555555555555555555555",
      "branch refs/heads/factory/issue-70",
    ].join("\r\n");

    const parsed = parseWorktreeListPorcelain(porcelain);
    expect(parsed).toEqual([
      { path: "/repo/main", branch: "refs/heads/main", prunable: false, locked: false, bare: false },
      { path: "/tmp/my worktrees/issue 7", branch: "refs/heads/factory/issue-7", prunable: false, locked: true, bare: false },
      { path: "/tmp/missing/issue-7-old", branch: "refs/heads/factory/issue-7", prunable: true, locked: false, bare: false },
      { path: "/tmp/detached", branch: null, prunable: false, locked: false, bare: false },
      { path: "/tmp/bare.git", branch: null, prunable: false, locked: false, bare: true },
      { path: "/tmp/issue-70", branch: "refs/heads/factory/issue-70", prunable: false, locked: false, bare: false },
    ]);

    // Exact match: factory/issue-7 must never match factory/issue-70.
    const matches = findWorktreesForBranch(porcelain, "factory/issue-7");
    expect(matches.map((wt) => wt.path)).toEqual(["/tmp/my worktrees/issue 7", "/tmp/missing/issue-7-old"]);
    expect(findWorktreesForBranch(porcelain, "refs/heads/factory/issue-7")).toEqual(matches);
  });

  it("plans removal of live worktrees, pruning of missing registrations, and branch deletion", () => {
    const porcelain = [
      "worktree /repo/main",
      "branch refs/heads/main",
      "",
      "worktree /tmp/wt-live",
      "branch refs/heads/factory/issue-7",
      "",
      "worktree /tmp/wt-gone",
      "branch refs/heads/factory/issue-7",
      "prunable",
    ].join("\n");

    expect(planStaleBranchReset(porcelain, "factory/issue-7")).toEqual({
      branch: "factory/issue-7",
      removeWorktrees: ["/tmp/wt-live"],
      pruneWorktrees: ["/tmp/wt-gone"],
      needsPrune: true,
    });

    expect(planStaleBranchReset("worktree /repo/main\nbranch refs/heads/main\n", "factory/issue-9")).toEqual({
      branch: "factory/issue-9",
      removeWorktrees: [],
      pruneWorktrees: [],
      needsPrune: false,
    });
  });
});
