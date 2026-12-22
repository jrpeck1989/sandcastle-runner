/**
 * Git adapter that replays an issue branch onto its base's current tip.
 *
 * The replay happens on git objects with `merge-tree` and `commit-tree`, so no
 * working tree is touched and a conflict leaves nothing to clean up.
 *
 * This is the only place in the runner that rewrites a published branch. The
 * push uses `--force-with-lease` pinned to the exact tip that was replayed, and
 * the same atomic push saves that tip on a recovery branch. If anybody pushed
 * in between, git rejects both updates.
 */
import { errorMessage } from "../core/bounded-sandbox.ts";
import { buildRecoveryBranchName } from "../core/engine-ports.ts";
import { baseRecordMessage, parseBaseRecord, type BranchCommit } from "../core/issue-branch.ts";
import { keptRef } from "../core/kept-commits.ts";
import { shortSha } from "../core/primitives.ts";
import type { BranchRestacker, RestackRequest, RestackResult } from "../core/restack.ts";
import { ORCHESTRATOR_GIT_FLAGS, ORCHESTRATOR_IDENTITY, parseCommitLog } from "./git-workspace.ts";
import { git, gitTry, type GitOptions } from "./git.ts";

export interface GitRestackerOptions {
  /** Orchestrator's clone of the repository. */
  readonly repoDir: string;
  readonly gitEnv?: Readonly<Record<string, string>>;
  /** Only report whether a branch is up to date. A branch that has to move comes back as `failed`, and nothing is pushed. */
  readonly readOnly?: boolean;
}

type OwnCommits =
  | { readonly ok: true; readonly commits: readonly BranchCommit[]; readonly recordedBase: { readonly branch: string; readonly sha: string } | null }
  | { readonly ok: false; readonly detail: string };

export const createGitRestacker = ({ repoDir, gitEnv, readOnly = false }: GitRestackerOptions): BranchRestacker => {
  const inRepo: GitOptions = { cwd: repoDir, ...(gitEnv === undefined ? {} : { env: gitEnv }) };
  const run = (args: readonly string[], stdin?: string) =>
    git([...ORCHESTRATOR_GIT_FLAGS, ...args], { ...inRepo, ...(stdin === undefined ? {} : { stdin }) });
  const attempt = (args: readonly string[]) => gitTry([...ORCHESTRATOR_GIT_FLAGS, ...args], inRepo);

  const tipOf = async (ref: string): Promise<string | null> => {
    const found = await attempt(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return found.code === 0 ? found.stdout.trim() : null;
  };
  const isAncestor = async (ancestor: string, of: string): Promise<boolean> =>
    (await attempt(["merge-base", "--is-ancestor", ancestor, of])).code === 0;

  /** The commits that belong to this issue: everything after its single base record. */
  const ownCommits = async (request: RestackRequest, tip: string, baseTip: string): Promise<OwnCommits> => {
    const range = `${baseTip}..${tip}`;
    const line = parseCommitLog(`${await run(["log", "--first-parent", "--reverse", "--format=%H%x1f%P%x1f%B%x00", range])}\n`);
    const recordIndexes = line.flatMap((commit, index) => (parseBaseRecord(commit.message)?.issue === request.issue ? [index] : []));
    const [recordIndex] = recordIndexes;

    let commits: readonly BranchCommit[];
    let recordedBase: { readonly branch: string; readonly sha: string } | null = null;
    if (recordIndex === undefined) {
      if (!request.adoptUnrecorded) {
        return { ok: false, detail: `${request.branch} has no base record for this ticket, so its own commits cannot be told apart from its parent's` };
      }
      if (!(await isAncestor(baseTip, tip))) {
        return { ok: false, detail: `${request.branch} has no base record and is not based on the current ${request.baseBranch}; rebase it onto ${request.baseBranch} by hand first` };
      }
      commits = line;
    } else {
      if (recordIndexes.length > 1) {
        return { ok: false, detail: `${request.branch} records its base ${recordIndexes.length} times, so its history cannot be trusted` };
      }
      const recordCommit = line[recordIndex];
      const record = recordCommit === undefined ? null : parseBaseRecord(recordCommit.message);
      const parent = recordCommit?.parents[0];
      // GitHub may have rebased the branch after a merge, which moves the record commit onto the new base.
      const trusted =
        record !== null &&
        parent !== undefined &&
        recordCommit?.parents.length === 1 &&
        (parent === record.sha || (await isAncestor(parent, baseTip)));
      if (!trusted) {
        return { ok: false, detail: `${request.branch} has a base record that does not match its history` };
      }
      recordedBase = parent === record.sha ? { branch: record.branch, sha: record.sha } : null;
      commits = line.slice(recordIndex + 1);
    }
    const merge = commits.find((commit) => commit.parents.length !== 1);
    if (merge !== undefined) {
      return { ok: false, detail: `${request.branch} contains merge commit ${shortSha(merge.sha)}, which a replay would flatten; GitHub stacks need linear history` };
    }
    return { ok: true, commits, recordedBase };
  };

  /** Recreates one commit on `onto`, keeping its author, date, and message. */
  const replay = async (commit: BranchCommit, onto: string): Promise<{ readonly tip: string } | { readonly files: readonly string[] }> => {
    const merged = await attempt([
      "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", `--merge-base=${commit.sha}^`, onto, commit.sha,
    ]);
    const [tree = "", ...files] = merged.stdout.split("\0").filter((part) => part !== "");
    if (merged.code === 1) return { files: [...new Set(files)] };
    if (merged.code !== 0) throw new Error(`git merge-tree failed: ${merged.stderr.trim()}`);
    const [name = "", email = "", date = ""] = (await run(["log", "-1", "--format=%an%x1f%ae%x1f%ad", "--date=raw", commit.sha])).split("\x1f");
    const message = await run(["log", "-1", "--format=%B", commit.sha]);
    return {
      tip: await git([...ORCHESTRATOR_IDENTITY, "commit-tree", tree, "-p", onto], {
        cwd: repoDir,
        env: { ...gitEnv, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date },
        stdin: `${message}\n`,
      }),
    };
  };

  const restack = async (request: RestackRequest): Promise<RestackResult> => {
    const { branch, baseBranch, issue } = request;
    await run(["fetch", "--quiet", "--prune", "origin"]);
    const tip = await tipOf(`refs/remotes/origin/${branch}`);
    const baseTip = await tipOf(`refs/remotes/origin/${baseBranch}`);
    const refused = (detail: string): RestackResult => ({ status: "refused", tip, detail });
    if (tip === null) return refused(`${branch} does not exist on the remote`);
    if (baseTip === null) return refused(`the base branch ${baseBranch} does not exist on the remote`);

    const kept = await tipOf(keptRef(branch));
    if (kept !== null && !(await isAncestor(kept, tip))) {
      return refused(`the runner's clone holds unpublished commits for ${branch} at ${shortSha(kept)} (${keptRef(branch)}); publish or delete them first`);
    }

    const own = await ownCommits(request, tip, baseTip);
    if (!own.ok) return refused(own.detail);
    if (own.recordedBase?.branch === baseBranch && own.recordedBase.sha === baseTip) {
      return { status: "up-to-date", tip, baseSha: baseTip };
    }

    if (readOnly) return { status: "failed", detail: `${branch} has to be restacked onto ${baseBranch} first` };

    let newTip = await git([...ORCHESTRATOR_IDENTITY, "commit-tree", `${baseTip}^{tree}`, "-p", baseTip], {
      ...inRepo,
      stdin: baseRecordMessage({ issue, branch: baseBranch, sha: baseTip }),
    });
    for (const commit of own.commits) {
      const replayed = await replay(commit, newTip);
      if ("files" in replayed) {
        const detail = `replaying ${shortSha(commit.sha)} of ${branch} onto ${baseBranch} at ${shortSha(baseTip)} conflicts in ${replayed.files.join(", ")}`;
        return { status: "conflict", tip, commit: commit.sha, files: replayed.files, detail };
      }
      newTip = replayed.tip;
    }

    // Already on the remote at `tip`, so this only stops a later run mistaking it for unpublished work.
    if (kept !== null) await run(["update-ref", "-d", keptRef(branch), kept]);
    await request.beforePush?.({ oldTip: tip, newTip });
    const recoveryBranch = buildRecoveryBranchName(branch, "restack", shortSha(tip));
    const pushed = await attempt([
      "push", "--quiet", "--atomic", `--force-with-lease=refs/heads/${branch}:${tip}`, "origin",
      `${newTip}:refs/heads/${branch}`, `${tip}:refs/heads/${recoveryBranch}`,
    ]);
    if (pushed.code !== 0) {
      return { status: "failed", detail: `the restacked ${branch} could not be pushed: ${pushed.stderr.replace(/\s+/g, " ").trim()}` };
    }
    return { status: "restacked", oldTip: tip, newTip, baseSha: baseTip, recoveryBranch };
  };

  return {
    restack: async (request) => {
      try {
        return await restack(request);
      } catch (error) {
        return { status: "failed", detail: `${request.branch} could not be restacked: ${errorMessage(error)}` };
      }
    },
  };
};
