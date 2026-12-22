/**
 * Keeps the last head the runner published for a branch under its own git ref.
 *
 * GitHub force-pushes a stacked branch when the pull request below it merges.
 * After that no branch holds the published commits any more, and GitHub does not
 * promise to serve them by hash. The restacker needs them to prove that the
 * rebased commits are still the runner's own.
 *
 * Like the repair state, these refs are not branches: they start no workflow and
 * show in no branch list. Saving needs the contents:write that publishing has.
 */
import { ORCHESTRATOR_GIT_FLAGS } from "./git-workspace.ts";
import { git } from "./git.ts";

const REF_ROOT = "refs/sandcastle/published";

/** Copies every saved head into the clone, and drops the ones the remote no longer has. */
export const PUBLISHED_HEADS_REFSPEC = `+${REF_ROOT}/*:${REF_ROOT}/*`;

export const publishedHeadRef = (branch: string): string => `${REF_ROOT}/${branch}`;

/** Replaces the saved head, also when a restack rewrote the branch since. The clone at `cwd` must hold `sha`. */
export const savePublishedHead = async (options: {
  readonly cwd: string;
  /** A remote name or URL. */
  readonly remote: string;
  readonly branch: string;
  readonly sha: string;
  readonly env?: Readonly<Record<string, string>>;
}): Promise<void> => {
  const { cwd, remote, branch, sha, env } = options;
  await git([...ORCHESTRATOR_GIT_FLAGS, "push", "--quiet", remote, `+${sha}:${publishedHeadRef(branch)}`], {
    cwd,
    ...(env === undefined ? {} : { env }),
  });
};
