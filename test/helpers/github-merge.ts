/**
 * What GitHub does to a stack when its bottom pull request merges. It rebases
 * the pull requests above it, keeps each commit's author and message, and drops
 * empty commits. The runner's base record is an empty commit, so it is lost.
 */
import type { TempProject } from "../../src/adapters/temp-project.ts";

export type MergeMethod = "merge" | "squash" | "rebase";

/** Merges `branch` into main with one of GitHub's three methods. Returns main's new tip. */
export const mergeOnGitHub = async (project: TempProject, branch: string, method: MergeMethod): Promise<string> => {
  const person = project.gitAsPerson;
  await person(["fetch", "--quiet", "origin"]);
  await person(["checkout", "--quiet", "-B", "main", "origin/main"]);
  if (method === "merge") await person(["merge", "--quiet", "--no-ff", "-m", `Merge ${branch}`, `origin/${branch}`]);
  if (method === "squash") {
    await person(["merge", "--quiet", "--squash", `origin/${branch}`]);
    await person(["commit", "--quiet", "-m", `Deliver ${branch}`]);
  }
  if (method === "rebase") {
    await person(["checkout", "--quiet", "-B", "rebase-merge", `origin/${branch}`]);
    await person(["rebase", "--quiet", "--force-rebase", "--no-keep-empty", "origin/main"]);
    await person(["checkout", "--quiet", "-B", "main", "rebase-merge"]);
  }
  await person(["push", "--quiet", "origin", "main"]);
  return project.remoteTip("main");
};

/** Force-pushes the commits of `branch` after `oldBase` onto `newBase`, without the empty ones. Returns the new tip. */
export const rebaseLikeGitHub = async (project: TempProject, branch: string, oldBase: string, newBase: string): Promise<string> => {
  const person = project.gitAsPerson;
  await person(["fetch", "--quiet", "origin"]);
  const from = /^[0-9a-f]{40}$/.test(oldBase) ? oldBase : `origin/${oldBase}`;
  await person(["checkout", "--quiet", "-B", "server-rebase", `origin/${branch}`]);
  await person(["rebase", "--quiet", "--no-keep-empty", "--onto", `origin/${newBase}`, from]);
  await person(["push", "--quiet", "--force", "origin", `HEAD:refs/heads/${branch}`]);
  return project.remoteTip(branch);
};

/**
 * What the "Rebase stack" button gives: like `rebaseLikeGitHub`, but the branch
 * first gets an empty, single-parent copy of the merge commit `merge`. Returns the new tip.
 */
export const rebaseStackButton = async (
  project: TempProject,
  branch: string,
  oldBase: string,
  newBase: string,
  merge: string,
): Promise<string> => {
  const person = project.gitAsPerson;
  await rebaseLikeGitHub(project, branch, oldBase, newBase);
  await person(["checkout", "--quiet", "-B", "stack-button", `origin/${newBase}`]);
  await person(["commit", "--quiet", "--allow-empty", `--reuse-message=${merge}`]);
  await person(["cherry-pick", `origin/${newBase}..server-rebase`]);
  await person(["push", "--quiet", "--force", "origin", `HEAD:refs/heads/${branch}`]);
  return project.remoteTip(branch);
};
