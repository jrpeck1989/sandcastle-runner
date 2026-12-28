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
 *
 * GitHub rebases a stacked branch itself when the pull request below it merges,
 * and drops the empty base-record commit. Such a branch is accepted only when
 * its commits are exactly what replaying the last published ones would give.
 * The one addition allowed is the empty copy of a merge commit that GitHub's
 * "Rebase stack" button puts in front of them.
 */
import { errorMessage } from "../core/bounded-sandbox.ts";
import { buildRecoveryBranchName } from "../core/engine-ports.ts";
import { baseRecordMessage, parseBaseRecord, type BranchCommit } from "../core/issue-branch.ts";
import { keptRef } from "../core/kept-commits.ts";
import { shortSha } from "../core/primitives.ts";
import type { BranchRestacker, RestackRequest, RestackResult } from "../core/restack.ts";
import { ORCHESTRATOR_GIT_FLAGS, ORCHESTRATOR_IDENTITY, parseCommitLog } from "./git-workspace.ts";
import { git, gitTry, type GitOptions } from "./git.ts";
import { PUBLISHED_HEADS_REFSPEC, publishedHeadRef, savePublishedHead } from "./published-head.ts";

export interface GitRestackerOptions {
  /** Orchestrator's clone of the repository. */
  readonly repoDir: string;
  readonly gitEnv?: Readonly<Record<string, string>>;
  /** Only report whether a branch is up to date. A branch that has to move comes back as `failed`, and nothing is pushed. */
  readonly readOnly?: boolean;
}

type OwnCommits =
  | {
      readonly ok: true;
      readonly commits: readonly BranchCommit[];
      readonly recordedBase: { readonly branch: string; readonly sha: string } | null;
      /** The published head these commits were proven to match, when the base record was lost. */
      readonly publishedTip?: string;
    }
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

  const firstParentLine = async (range: string): Promise<readonly BranchCommit[]> =>
    parseCommitLog(`${await run(["log", "--first-parent", "--reverse", "--format=%H%x1f%P%x1f%B%x00", range])}\n`);

  /** The author, author date, and message of a commit, which every rebase keeps. */
  const authorshipOf = async (sha: string): Promise<string> =>
    (await run(["log", "-1", "--date=raw", "--format=%an%x1f%ae%x1f%ad%x1f%B", sha])).trimEnd();
  const treeOf = (commit: string): Promise<string> => run(["rev-parse", "--verify", `${commit}^{tree}`]);
  /** Everything a rebase must leave as it was: the resulting files, the author, and the message. */
  const contentOf = async (sha: string): Promise<string> => `${await treeOf(sha)}\x1f${await authorshipOf(sha)}`;

  /** The commits of the last published head that belong to this issue, and the base they sat on, read from its own base record. */
  const publishedCommits = async (
    request: RestackRequest,
    publishedTip: string,
    baseTip: string,
  ): Promise<{ readonly commits: readonly BranchCommit[]; readonly baseSha: string } | null> => {
    const line = await firstParentLine(`${baseTip}..${publishedTip}`);
    const records = line.flatMap((commit, index) => {
      const record = parseBaseRecord(commit.message);
      return record?.ticketId === request.ticketId ? [{ commit, index, record }] : [];
    });
    const [found] = records;
    if (found === undefined || records.length !== 1 || found.commit.parents.length !== 1 || found.commit.parents[0] !== found.record.sha) return null;
    const commits = line.slice(found.index + 1);
    return commits.length > 0 && commits.every((commit) => commit.parents.length === 1) ? { commits, baseSha: found.record.sha } : null;
  };

  /**
   * Leaves out the copies of merge commits that GitHub's "Rebase stack" button
   * puts in front of a branch's own commits. A copy changes no file, and has the
   * author, date, and message of a merge that `start` already holds and that
   * landed after the ticket was last published.
   */
  const withoutMergeCopies = async (commits: readonly BranchCommit[], start: string, publishedBase: string): Promise<readonly BranchCommit[]> => {
    const startTree = await treeOf(start);
    let copies = 0;
    let merges: ReadonlySet<string> | null = null;
    for (const commit of commits) {
      if ((await treeOf(commit.sha)) !== startTree) break;
      if (merges === null) {
        const landed = (await firstParentLine(`${publishedBase}..${start}`)).filter(({ parents }) => parents.length > 1);
        merges = new Set(await Promise.all(landed.map(({ sha }) => authorshipOf(sha))));
      }
      if (!merges.has(await authorshipOf(commit.sha))) break;
      copies += 1;
    }
    return commits.slice(copies);
  };

  /**
   * Where a rebased branch may start: the base's current tip, or a tip the
   * runner itself moved the base away from. GitHub rebases a whole stack at
   * once, so when the runner then restacks a lower branch, the one above it
   * still sits on the tip that restack saved as a recovery branch.
   */
  const startsOf = async (baseBranch: string, baseTip: string, tip: string): Promise<readonly string[]> => {
    const anyRestack = buildRecoveryBranchName(baseBranch, "restack", "0").replace(/0$/, "*");
    const saved = await run(["for-each-ref", "--format=%(objectname)", `refs/remotes/origin/${anyRestack}`]);
    const starts: string[] = [];
    for (const start of new Set([baseTip, ...saved.split("\n").filter((sha) => sha !== "")])) {
      if (await isAncestor(start, tip)) starts.push(start);
    }
    return starts;
  };

  /**
   * Proves that a branch without a base record holds exactly the commits the
   * runner last published for this ticket. It replays the published commits onto
   * the place the branch starts from, and compares every result with the commit
   * that is there now. Anything added, removed, or edited makes them differ,
   * except for GitHub's own empty copies of merge commits.
   */
  const verifyAgainstPublished = async (request: RestackRequest, tip: string, baseTip: string): Promise<OwnCommits> => {
    const { branch, baseBranch } = request;
    const no = (detail: string): OwnCommits => ({ ok: false, detail });
    await run(["fetch", "--quiet", "--no-tags", "--prune", "--no-write-fetch-head", "--no-auto-maintenance", "origin", PUBLISHED_HEADS_REFSPEC]);
    const publishedTip = await tipOf(publishedHeadRef(branch));
    if (publishedTip === null) return no("there is no saved copy of what the runner last published to compare them with");
    const published = await publishedCommits(request, publishedTip, baseTip);
    if (published === null) return no(`the saved copy of what the runner last published, ${shortSha(publishedTip)}, cannot be trusted`);
    const starts = await startsOf(baseBranch, baseTip, tip);
    if (starts.length === 0) return no(`it is not based on the current ${baseBranch}`);

    for (const start of starts) {
      const line = await firstParentLine(`${start}..${tip}`);
      if (line[0]?.parents[0] !== start || line.some((commit) => commit.parents.length !== 1)) continue;
      const commits = await withoutMergeCopies(line, start, published.baseSha);
      if (commits.length > 0 && (await sameAsReplayed(commits, published.commits, start))) return { ok: true, commits, recordedBase: null, publishedTip };
    }
    return no(`they are not the commits the runner last published at ${shortSha(publishedTip)}`);
  };

  const sameAsReplayed = async (commits: readonly BranchCommit[], published: readonly BranchCommit[], start: string): Promise<boolean> => {
    let onto = start;
    let matched = 0;
    for (const commit of published) {
      const replayed = await replay(commit, onto);
      if ("files" in replayed) return false;
      // GitHub drops a commit that changes nothing.
      if ((await treeOf(replayed.tip)) === (await treeOf(onto))) continue;
      const actual = commits[matched];
      if (actual === undefined || (await contentOf(actual.sha)) !== (await contentOf(replayed.tip))) return false;
      matched += 1;
      onto = replayed.tip;
    }
    return matched === commits.length;
  };

  /** The commits that belong to this issue: everything after its single base record. */
  const ownCommits = async (request: RestackRequest, tip: string, baseTip: string): Promise<OwnCommits> => {
    const range = `${baseTip}..${tip}`;
    const line = await firstParentLine(range);
    const recordIndexes = line.flatMap((commit, index) => (parseBaseRecord(commit.message)?.ticketId === request.ticketId ? [index] : []));
    const [recordIndex] = recordIndexes;

    let commits: readonly BranchCommit[];
    let recordedBase: { readonly branch: string; readonly sha: string } | null = null;
    if (recordIndex === undefined) {
      const verified = await verifyAgainstPublished(request, tip, baseTip);
      if (verified.ok) return verified;
      if (!request.adoptUnrecorded) {
        return {
          ok: false,
          detail: `${request.branch} has no base record for this ticket, so its own commits cannot be told apart from its parent's: ${verified.detail}`,
        };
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
      // A rebase that keeps empty commits moves the record onto the new base. GitHub's own rebase drops it instead.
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

  const restack = async (request: RestackRequest): Promise<RestackResult> => {
    const { branch, baseBranch, ticketId } = request;
    await run(["fetch", "--quiet", "--prune", "--no-auto-maintenance", "origin"]);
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
      stdin: baseRecordMessage({ ticketId, branch: baseBranch, sha: baseTip }),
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
    await request.beforePush?.({ oldTip: tip, newTip, ...(own.publishedTip === undefined ? {} : { publishedTip: own.publishedTip }) });
    const recoveryBranch = buildRecoveryBranchName(branch, "restack", shortSha(tip));
    const pushed = await attempt([
      "push", "--quiet", "--atomic", `--force-with-lease=refs/heads/${branch}:${tip}`, "origin",
      `${newTip}:refs/heads/${branch}`, `${tip}:refs/heads/${recoveryBranch}`,
      `+${newTip}:${publishedHeadRef(branch)}`,
    ]);
    if (pushed.code !== 0) {
      return { status: "failed", detail: `the restacked ${branch} could not be pushed: ${pushed.stderr.replace(/\s+/g, " ").trim()}` };
    }
    return { status: "restacked", oldTip: tip, newTip, baseSha: baseTip, recoveryBranch };
  };

  return {
    savePublished: (branch, sha) =>
      savePublishedHead({ cwd: repoDir, remote: "origin", branch, sha, ...(gitEnv === undefined ? {} : { env: gitEnv }) }),
    restack: async (request) => {
      try {
        return await restack(request);
      } catch (error) {
        return { status: "failed", detail: `${request.branch} could not be restacked: ${errorMessage(error)}` };
      }
    },
  };
};
