/**
 * Hardened disposable GitWorkspace adapter.
 *
 * Security & correctness invariants:
 * - All branch-selection, base-record, kept-commit, start-tip, agent-branch
 *   classification, publish-planning, and check-outcome decisions live in pure
 *   `src/core/` modules.
 * - The agent works in its own separate clone (`paths.dir`) sharing no git
 *   config, hooks, or object store with the orchestrator's clone (`repoDir`).
 * - The orchestrator never runs git with `paths.dir` as `--git-dir` and
 *   disables global hooks and GPG signing on its own git operations so
 *   realistic developer git configs never interfere.
 * - Commits are read from `paths.dir` exclusively via
 *   `git -c fetch.fsckObjects=true fetch --no-tags --no-recurse-submodules --no-write-fetch-head`
 *   with `GIT_NO_LAZY_FETCH=1`.
 * - Uncommitted diffs use a randomized temporary `GIT_INDEX_FILE` against the
 *   orchestrator's own `--git-dir`.
 * - History rewrites and branch renames preserve commits under unique,
 *   non-overwritten quarantine refs (`refs/factory/quarantine/...`).
 * - Verification checks execute via the configured `checkRunner` (secret-free
 *   container runner in production, or local cleared-env runner in offline
 *   simulations) on a git-less, owner-only randomized checkout copy, followed
 *   by a tamper diff returning a distinct `tampered` outcome.
 * - Only the `node_modules` of a passed check is kept, only for reviews of that
 *   exact commit, and only as a read-only mount. Every new check discards it first.
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AGENT_WORKSPACE_DIR } from "../core/agent-container.ts";
import { errorMessage } from "../core/bounded-sandbox.ts";
import { checkOutcome, type CheckOutcome } from "../core/check-outcome.ts";
import type {
  AgentRunRequest,
  AgentRunResult,
  BranchState,
  CheckCommandRunner,
  GitWorkspace,
  ReadOnlyMount,
  ReviewDiffContext,
  ReviewRunOutcome,
  WorkSession,
} from "../core/git-workspace-port.ts";
import {
  assessBaseRecord,
  baseRecordMessage,
  classifyAgentBranch,
  factoryBranch,
  parseBaseRecord,
  sameBaseRecord,
  type AgentBranchClassification,
  type BaseRecordAssessment,
  type BaseRef,
  type BranchCommit,
} from "../core/issue-branch.ts";
import {
  decideKeepAfterAgentRead,
  keptRef,
  planLeftover,
  planStart,
  quarantineRef,
  shouldForgetKeptAfterPublish,
  type QuarantineReason,
} from "../core/kept-commits.ts";
import { shortSha } from "../core/primitives.ts";
import {
  planPublish,
  pushOutcome,
  type PublishBranchOutcome,
  type PublishResult,
  type RemoteTipRead,
} from "../core/publish-plan.ts";
import { localProcessCheckRunner } from "./check-container.ts";
import {
  disableRepoAutoMaintenance,
  git,
  GIT_NO_AUTO_MAINTENANCE_FLAGS,
  gitTry,
  type GitOptions,
} from "./git.ts";
import { removeTree } from "./remove-tree.ts";

export interface GitWorkspaceOptions {
  /** Orchestrator's clone of the repository. The agent never operates here. */
  readonly repoDir: string;
  /** Directory outside the clone for disposable agent clones, checkouts, and temp indexes. */
  readonly worktreeRoot: string;
  /** Runs the implementation agent with `cwd` as its working directory. */
  readonly runAgent: (cwd: string, request: AgentRunRequest) => Promise<AgentRunResult>;
  /** Project verification check command executed via `checkRunner` on a clean git-less copy. */
  readonly checkCommand: string;
  readonly checkLimitMs: number;
  /**
   * Executes the verification check command on the clean checkout copy.
   * Pass `createContainerCheckRunner(...)` to run checks inside a fresh,
   * secret-free container; defaults to `localProcessCheckRunner`.
   */
  readonly checkRunner?: CheckCommandRunner;
  /** Optional custom branch prefix; defaults to `factory/issue-`. */
  readonly branchPrefix?: string;
  /** Extra environment variables for orchestrator git commands. */
  readonly gitEnv?: Readonly<Record<string, string>>;
  /**
   * When false (default), local unpublished commits stop a `create` run instead
   * of silently re-pushing a branch a maintainer may have deleted on the remote.
   */
  readonly allowReviveDeletedBranch?: boolean;
  /** Callback for non-fatal cleanup warnings. Defaults to writing to stderr. */
  readonly warn?: (message: string) => void;
}

const REMOTE = "origin";
const ZERO_OID = "0".repeat(40);
export const ORCHESTRATOR_GIT_FLAGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgsign=false",
  ...GIT_NO_AUTO_MAINTENANCE_FLAGS,
] as const;
export const ORCHESTRATOR_IDENTITY = [
  ...ORCHESTRATOR_GIT_FLAGS,
  "-c",
  "user.name=Sandcastle Factory",
  "-c",
  "user.email=factory@users.noreply.github.com",
] as const;
const FETCH_FROM_AGENT = [
  ...ORCHESTRATOR_GIT_FLAGS,
  "-c",
  "fetch.fsckObjects=true",
  "fetch",
  "--quiet",
  "--no-tags",
  "--no-recurse-submodules",
  "--no-write-fetch-head",
  "--no-auto-maintenance",
] as const;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

export const parseCommitLog = (stdout: string): BranchCommit[] =>
  stdout
    .split("\0")
    .slice(0, -1)
    .map((entry) => {
      const cleaned = entry.replace(/^\n+/, "");
      const firstSep = cleaned.indexOf("\x1f");
      const secondSep = cleaned.indexOf("\x1f", firstSep + 1);
      const sha = firstSep >= 0 ? cleaned.slice(0, firstSep).trim() : "";
      const parentsRaw = firstSep >= 0 && secondSep > firstSep ? cleaned.slice(firstSep + 1, secondSep).trim() : "";
      const message = secondSep >= 0 ? cleaned.slice(secondSep + 1).trim() : "";
      const parents = parentsRaw === "" ? [] : parentsRaw.split(/\s+/);
      return { sha, parents, message };
    });

const parseHeadSymref = (stdout: string): { readonly headBranch: string | null; readonly hasHead: boolean } => {
  let headBranch: string | null = null;
  let hasHead = false;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const symMatch = /^ref:\s+refs\/heads\/(.+)\tHEAD$/.exec(trimmed);
    if (symMatch !== null) {
      headBranch = symMatch[1] ?? null;
      continue;
    }
    if (/^[0-9a-f]{40}\tHEAD$/.test(trimmed)) {
      hasHead = true;
    }
  }
  return { headBranch, hasHead };
};

const repository = (options: GitWorkspaceOptions) => {
  const inRepo: GitOptions = {
    cwd: options.repoDir,
    ...(options.gitEnv === undefined ? {} : { env: options.gitEnv }),
  };
  const agentReadEnv: Readonly<Record<string, string>> = { ...options.gitEnv, GIT_NO_LAZY_FETCH: "1" };

  const tipOf = async (ref: string): Promise<string | null> => {
    const result = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], inRepo);
    return result.code === 0 ? result.stdout.trim() : null;
  };

  const isAncestor = async (ancestor: string, of: string): Promise<boolean> =>
    (await gitTry([...ORCHESTRATOR_GIT_FLAGS, "merge-base", "--is-ancestor", ancestor, of], inRepo)).code === 0;

  const isFirstParentAncestor = async (ancestor: string, tip: string): Promise<boolean> => {
    if (ancestor === tip) return true;
    const log = await gitTry(
      [...ORCHESTRATOR_GIT_FLAGS, "log", "--first-parent", "--format=%P", `${ancestor}..${tip}`],
      inRepo,
    );
    if (log.code !== 0 || log.stdout === "") return false;
    const lines = log.stdout.replace(/\n$/, "").split("\n");
    const oldestParents = lines.at(-1);
    if (oldestParents === undefined || oldestParents.trim() === "") return false;
    const [firstParent] = oldestParents.trim().split(/\s+/);
    return firstParent === ancestor;
  };

  const readLog = async (range: string, firstParentOnly: boolean): Promise<BranchCommit[] | null> => {
    const args = [
      ...ORCHESTRATOR_GIT_FLAGS,
      "log",
      ...(firstParentOnly ? ["--first-parent"] : []),
      "--reverse",
      "--format=%H%x1f%P%x1f%B%x00",
      range,
    ];
    const log = await gitTry(args, inRepo);
    if (log.code !== 0) return null;
    return parseCommitLog(log.stdout);
  };

  const assessRecord = async (tip: string, base: BaseRef): Promise<BaseRecordAssessment> => {
    const range = `${base.sha}..${tip}`;
    const firstParentCommits = await readLog(range, true);
    if (firstParentCommits === null) return { status: "missing" };
    const allCommitsAfterBase = (await readLog(range, false)) ?? firstParentCommits;
    const tipContainsSelectedBase = await isAncestor(base.sha, tip);
    return assessBaseRecord({ base, firstParentCommits, allCommitsAfterBase, tipContainsSelectedBase });
  };

  const readRemoteTip = async (remoteBranch: string): Promise<RemoteTipRead> => {
    const listed = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "ls-remote", REMOTE, remoteBranch], inRepo);
    if (listed.code !== 0) return { ok: false, error: oneLine(listed.stderr) };
    const sha = listed.stdout.trim().split(/\s+/)[0] || null;
    return { ok: true, tip: sha };
  };

  const saveQuarantineRef = async (branch: string, reason: QuarantineReason, tip: string): Promise<string> => {
    const token = `${shortSha(tip)}-${randomBytes(6).toString("hex")}`;
    const ref = quarantineRef(branch, reason, token);
    // Passing ZERO_OID guarantees git never overwrites an existing quarantine ref.
    await git([...ORCHESTRATOR_GIT_FLAGS, "update-ref", ref, tip, ZERO_OID], inRepo);
    return ref;
  };

  return {
    inRepo,
    tipOf,
    isAncestor,
    isFirstParentAncestor,
    assessRecord,
    readRemoteTip,
    saveQuarantineRef,
    fetchRefFromAgent: (dir: string, sourceRef: string, into: string) =>
      gitTry([...FETCH_FROM_AGENT, dir, `+${sourceRef}:${into}`], { ...inRepo, env: agentReadEnv }),
    readAgentHeadSymref: async (dir: string) => {
      const result = await gitTry(
        [...ORCHESTRATOR_GIT_FLAGS, "-c", "fetch.fsckObjects=true", "ls-remote", "--symref", dir, "HEAD"],
        { ...inRepo, env: agentReadEnv },
      );
      if (result.code !== 0) return { headBranch: null, hasHead: false };
      return parseHeadSymref(result.stdout);
    },
    forget: (ref: string) => gitTry([...ORCHESTRATOR_GIT_FLAGS, "update-ref", "-d", ref], inRepo),
  };
};

type Repository = ReturnType<typeof repository>;

export const gitWorkspace = (options: GitWorkspaceOptions): GitWorkspace => {
  const repo = repository(options);
  const { inRepo, tipOf, isAncestor, assessRecord } = repo;
  const remoteRef = (branch: string) => `refs/remotes/${REMOTE}/${branch}`;

  const clearLeftover = async (paths: SessionPaths, branch: string): Promise<void> => {
    if (existsSync(paths.dir)) {
      const leftoverRef = `refs/factory/leftover/${branch}`;
      const fetched = await repo.fetchRefFromAgent(paths.dir, `refs/heads/${branch}`, leftoverRef);
      const leftover = fetched.code === 0 ? await tipOf(leftoverRef) : null;
      if (leftover !== null) {
        const kept = await tipOf(keptRef(branch));
        const plan = planLeftover({
          kept,
          leftover,
          keptInLeftover: kept !== null && (await isAncestor(kept, leftover)),
          leftoverInKept: kept !== null && (await isAncestor(leftover, kept)),
        });
        await repo.forget(leftoverRef);
        if (plan === "stop") {
          throw new Error(
            `an earlier run left commits for ${branch} at ${shortSha(leftover)} in ${paths.dir}, and they have diverged from the unpublished commits at ${keptRef(branch)}. Nothing was discarded. Remove that directory or delete that ref, then run again`,
          );
        }
        if (plan === "keep-leftover") {
          await git([...ORCHESTRATOR_GIT_FLAGS, "update-ref", keptRef(branch), leftover], inRepo);
        }
      }
    }
    const stuck = removePaths(paths);
    if (stuck.length > 0) {
      throw new Error(
        `${stuck.map(({ path, reason }) => `could not remove ${path}, which an earlier run left behind: ${reason}`).join("; ")}. Remove it by hand, then run again`,
      );
    }
  };

  return {
    inspect: async (ticketId, base) => {
      await git([...ORCHESTRATOR_GIT_FLAGS, "fetch", "--prune", "--no-auto-maintenance", REMOTE], inRepo);
      const branch = factoryBranch(ticketId, options.branchPrefix);
      const tip = await tipOf(remoteRef(branch));
      const baseTip = await tipOf(remoteRef(base.branch));
      const branchPrefixField = options.branchPrefix === undefined ? {} : { branchPrefix: options.branchPrefix };
      if (tip === null) return { ticketId, ...branchPrefixField, base, baseTip, existing: null };
      const assessment = await assessRecord(tip, base);
      const containsBase = assessment.status === "valid" && (await isAncestor(assessment.record.sha, tip));
      return { ticketId, ...branchPrefixField, base, baseTip, existing: { tip, assessment, containsBase } };
    },

    open: async (plan) => {
      const { branch, base } = plan;
      mkdirSync(options.worktreeRoot, { recursive: true });
      const slug = branch.replaceAll("/", "-");
      const paths: SessionPaths = {
        root: options.worktreeRoot,
        dir: join(options.worktreeRoot, slug),
        checkPrefix: `${slug}.check`,
        reviewPrefix: `${slug}.review`,
        indexPrefix: `${slug}.index`,
      };
      await clearLeftover(paths, branch);

      const remoteStart = plan.kind === "create" ? base.sha : plan.tip;
      const kept = await tipOf(keptRef(branch));
      let keptAssessment: BaseRecordAssessment | null = null;
      if (kept !== null) {
        keptAssessment = await assessRecord(kept, base);
      }

      const start = planStart({
        branch,
        kind: plan.kind,
        remoteStart,
        ...(options.allowReviveDeletedBranch === undefined
          ? {}
          : { allowReviveDeletedBranch: options.allowReviveDeletedBranch }),
        kept:
          kept === null
            ? null
            : {
                tip: kept,
                onRemote: await isAncestor(kept, remoteStart),
                extendsRemote: await isAncestor(remoteStart, kept),
                recordMatches:
                  keptAssessment !== null &&
                  keptAssessment.status === "valid" &&
                  sameBaseRecord(keptAssessment.record, { ticketId: plan.ticketId, ...base }),
              },
      });
      if (start.kind === "stop") throw new Error(start.reason);
      if (start.kind === "fresh" && start.forgetKept) await repo.forget(keptRef(branch));

      let lastKnownRemoteTip = start.lastKnownRemoteTip;
      let startTip = start.startTip;
      if (plan.kind === "create") {
        if (start.needsBaseRecordCommit) {
          startTip = await git([...ORCHESTRATOR_IDENTITY, "commit-tree", `${base.sha}^{tree}`, "-p", base.sha], {
            ...inRepo,
            stdin: baseRecordMessage({ ticketId: plan.ticketId, ...base }),
          });
        }
        await git([...ORCHESTRATOR_GIT_FLAGS, "push", REMOTE, `${startTip}:refs/heads/${branch}`], inRepo);
        lastKnownRemoteTip = startTip;
        await repo.forget(keptRef(branch));
      }

      const candidate = `refs/factory/candidate/${branch}`;
      try {
        await git([...ORCHESTRATOR_GIT_FLAGS, "update-ref", candidate, startTip], inRepo);
        const inAgentDir: GitOptions = { ...inRepo, cwd: paths.dir };
        await git([...ORCHESTRATOR_GIT_FLAGS, "init", "--quiet", `--initial-branch=${branch}`, paths.dir], inRepo);
        await disableRepoAutoMaintenance(paths.dir, options.gitEnv === undefined ? {} : { env: options.gitEnv });
        await git(
          [
            ...ORCHESTRATOR_GIT_FLAGS,
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-auto-maintenance",
            options.repoDir,
            `+${candidate}:${remoteRef(branch)}`,
            `+${remoteRef(base.branch)}:${remoteRef(base.branch)}`,
          ],
          inAgentDir,
        );
        await git([...ORCHESTRATOR_GIT_FLAGS, "checkout", "--quiet", "-B", branch, remoteRef(branch)], inAgentDir);
        const gitDir = await git([...ORCHESTRATOR_GIT_FLAGS, "rev-parse", "--absolute-git-dir"], inRepo);
        return session({
          ...options,
          checkRunner: options.checkRunner ?? localProcessCheckRunner,
          repo,
          paths,
          gitDir,
          branch,
          base,
          candidate,
          startTip,
          lastKnownRemoteTip,
        });
      } catch (error) {
        removePaths(paths);
        throw error;
      }
    },
  };
};

interface SessionPaths {
  readonly root: string;
  readonly dir: string;
  readonly checkPrefix: string;
  readonly reviewPrefix: string;
  readonly indexPrefix: string;
}

interface Stuck {
  readonly path: string;
  readonly reason: string;
}

const matchingEntries = (root: string, prefixes: readonly string[]): string[] => {
  try {
    return readdirSync(root)
      .filter((name) => prefixes.some((prefix) => name === prefix || name.startsWith(`${prefix}-`)))
      .map((name) => join(root, name));
  } catch {
    return [];
  }
};

const removePaths = (paths: SessionPaths): Stuck[] =>
  [paths.dir, ...matchingEntries(paths.root, [paths.checkPrefix, paths.reviewPrefix, paths.indexPrefix])].flatMap((path) => {
    const reason = removeTree(path);
    return reason === null ? [] : [{ path, reason }];
  });

interface SessionContext extends GitWorkspaceOptions {
  readonly checkRunner: CheckCommandRunner;
  readonly repo: Repository;
  readonly paths: SessionPaths;
  readonly gitDir: string;
  readonly branch: string;
  readonly base: BaseRef;
  readonly candidate: string;
  readonly startTip: string;
  readonly lastKnownRemoteTip: string | null;
}

interface FetchedAgentState {
  readonly tip: string;
  readonly classification: AgentBranchClassification;
  readonly quarantineRef?: string;
}

/** Never follows a symlink: agent-written code created whatever is at `path`. */
const statWithoutFollowing = (path: string) => lstatSync(path, { throwIfNoEntry: false });

const session = (ctx: SessionContext): WorkSession => {
  const { repo, paths, branch, base } = ctx;
  const { inRepo } = repo;
  const remoteBranch = `refs/heads/${branch}`;
  let fetchedAgentState: FetchedAgentState | undefined;
  let lastKnownRemoteTip = ctx.lastKnownRemoteTip;
  let currentAnchorTip = ctx.startTip;
  const warn = ctx.warn ?? ((message: string) => void process.stderr.write(`sandcastle-runner: ${message}\n`));

  // Under the check prefix, so `removePaths` also clears one that a crashed run left behind.
  const dependenciesDir = join(paths.root, `${paths.checkPrefix}-deps`);
  let retainedDependencies: { readonly tip: string; readonly nodeModulesDir: string } | undefined;

  const discardDependencies = (): void => {
    retainedDependencies = undefined;
    const reason = removeTree(dependenciesDir);
    if (reason !== null) warn(`could not remove ${dependenciesDir}: ${reason}`);
  };

  /** Best effort: a review without installed dependencies is better than a failed check. */
  const retainDependencies = (tree: string, tip: string): void => {
    try {
      const installed = join(tree, "node_modules");
      if (statWithoutFollowing(installed)?.isDirectory() !== true) return;
      mkdirSync(dependenciesDir, { mode: 0o700 });
      const nodeModulesDir = join(realpathSync(dependenciesDir), "node_modules");
      renameSync(installed, nodeModulesDir);
      retainedDependencies = { tip, nodeModulesDir };
    } catch (error) {
      warn(`could not keep the check's node_modules for the review: ${errorMessage(error)}`);
      discardDependencies();
    }
  };

  /** Nothing is mounted over a `node_modules` entry that the commit itself tracks, a dangling symlink included. */
  const dependencyMounts = (reviewDir: string, tip: string): readonly ReadOnlyMount[] =>
    retainedDependencies?.tip === tip && statWithoutFollowing(join(reviewDir, "node_modules")) === undefined
      ? [{ source: retainedDependencies.nodeModulesDir, target: `${AGENT_WORKSPACE_DIR}/node_modules` }]
      : [];

  const randomIndexPath = (dir: string, prefix: string): string =>
    join(dir, `${prefix}-${randomBytes(8).toString("hex")}`);

  const readAgentBranch = async (): Promise<FetchedAgentState> => {
    const fetchedExpected = await repo.fetchRefFromAgent(paths.dir, `refs/heads/${branch}`, ctx.candidate);
    const expectedBranchTip =
      fetchedExpected.code === 0 ? await repo.tipOf(ctx.candidate) : null;

    const { headBranch, hasHead } = await repo.readAgentHeadSymref(paths.dir);
    let headTip: string | null = null;
    const needsHeadFetch =
      hasHead && (expectedBranchTip === null || (expectedBranchTip === currentAnchorTip && headBranch !== branch));
    if (needsHeadFetch) {
      const tempHeadRef = `refs/factory/agent-head/${branch}-${randomBytes(6).toString("hex")}`;
      try {
        const fetchedHead = await repo.fetchRefFromAgent(paths.dir, "HEAD", tempHeadRef);
        if (fetchedHead.code === 0) {
          headTip = await repo.tipOf(tempHeadRef);
        }
      } finally {
        await repo.forget(tempHeadRef);
      }
    }

    const keepsStartFirstParent =
      expectedBranchTip !== null && (await repo.isFirstParentAncestor(currentAnchorTip, expectedBranchTip));

    const classification = classifyAgentBranch({
      expectedBranch: branch,
      startTip: currentAnchorTip,
      expectedBranchTip,
      headBranch,
      headTip,
      keepsStartFirstParent,
    });

    const keepDecision = decideKeepAfterAgentRead(
      classification.kind === "ok"
        ? { kind: "ok", tip: classification.tip, lastKnownRemoteTip }
        : classification.kind === "history-rewritten"
          ? {
              kind: "history-rewritten",
              preserveTip: classification.preserveTip,
              lastKnownRemoteTip,
            }
          : {
              kind: "branch-renamed",
              preserveTip: classification.preserveTip,
              lastKnownRemoteTip,
            },
    );

    let savedQuarantineRef: string | undefined;
    if (keepDecision.action === "keep") {
      await git([...ORCHESTRATOR_GIT_FLAGS, "update-ref", keptRef(branch), keepDecision.tip], inRepo);
    } else if (keepDecision.action === "quarantine") {
      savedQuarantineRef = await repo.saveQuarantineRef(branch, keepDecision.reason, keepDecision.tip);
    }

    const resolvedTip =
      classification.kind === "ok"
        ? classification.tip
        : classification.kind === "history-rewritten"
          ? classification.tip
          : (classification.preserveTip ?? currentAnchorTip);

    return (fetchedAgentState = {
      tip: resolvedTip,
      classification,
      ...(savedQuarantineRef === undefined ? {} : { quarantineRef: savedQuarantineRef }),
    });
  };

  const compareWithCommit = async (
    dir: string,
    tip: string,
    index: string,
  ): Promise<{ readonly changed: string[]; readonly added: string[] }> => {
    rmSync(index, { force: true });
    const viewing: GitOptions = {
      cwd: dir,
      env: { ...ctx.gitEnv, GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: "0" },
    };
    const onFiles = [
      ...ORCHESTRATOR_GIT_FLAGS,
      `--git-dir=${ctx.gitDir}`,
      `--work-tree=${dir}`,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
    ];
    const splitNull = (output: string) => output.split("\0").filter((entry) => entry !== "");
    try {
      await git([...onFiles, "read-tree", tip], viewing);
      await gitTry([...onFiles, "update-index", "-q", "--refresh", "--ignore-submodules"], viewing);
      const changed = await git(
        [...onFiles, "diff-files", "--name-only", "-z", "--no-ext-diff", "--ignore-submodules=all"],
        viewing,
      );
      const added = await git([...onFiles, "ls-files", "--others", "--exclude-standard", "-z"], viewing);
      return { changed: splitNull(changed), added: splitNull(added) };
    } finally {
      rmSync(index, { force: true });
    }
  };

  const uncommitted = async (tip: string): Promise<string[]> => {
    const tempIndex = randomIndexPath(paths.root, paths.indexPrefix);
    const { changed, added } = await compareWithCommit(paths.dir, tip, tempIndex);
    return [...changed, ...added];
  };

  const toPublishBranchOutcome = (state: FetchedAgentState): PublishBranchOutcome => {
    if (state.classification.kind === "ok") return { kind: "ok" };
    if (state.classification.kind === "history-rewritten") {
      return {
        kind: "history-rewritten",
        ...(state.quarantineRef === undefined ? {} : { quarantineRef: state.quarantineRef }),
      };
    }
    return {
      kind: "branch-renamed",
      actualBranch: state.classification.actualBranch,
      ...(state.quarantineRef === undefined ? {} : { quarantineRef: state.quarantineRef }),
    };
  };

  return {
    runAgent: (request) => ctx.runAgent(paths.dir, request),

    state: async (): Promise<BranchState> => {
      const current = await readAgentBranch();
      const { tip, classification, quarantineRef: qRef } = current;
      const newCommits =
        classification.kind === "ok"
          ? Number(await git([...ORCHESTRATOR_GIT_FLAGS, "rev-list", "--count", `${ctx.startTip}..${tip}`], inRepo))
          : 0;
      const differsFromBase =
        (await gitTry([...ORCHESTRATOR_GIT_FLAGS, "diff", "--quiet", "--no-ext-diff", "--no-textconv", base.sha, tip], inRepo))
          .code !== 0;

      return {
        head: tip,
        newCommits,
        differsFromBase,
        uncommitted: await uncommitted(tip),
        branchStatus: classification.kind,
        ...(classification.kind === "branch-renamed" ? { renamedTo: classification.actualBranch } : {}),
        ...(qRef === undefined ? {} : { quarantineRef: qRef }),
      };
    },

    runCheck: async (): Promise<CheckOutcome> => {
      discardDependencies();
      const { tip } = fetchedAgentState ?? (await readAgentBranch());
      const home = realpathSync(mkdtempSync(join(paths.root, `${paths.checkPrefix}-`)));
      const tree = join(home, "tree");
      const checkoutIndex = randomIndexPath(home, "checkout-index");
      const verifyIndex = randomIndexPath(home, "verify-index");
      try {
        mkdirSync(tree);
        const writing: GitOptions = { ...inRepo, env: { ...ctx.gitEnv, GIT_INDEX_FILE: checkoutIndex } };
        const fromRepo = [...ORCHESTRATOR_GIT_FLAGS, `--git-dir=${ctx.gitDir}`, `--work-tree=${tree}`];
        await git([...fromRepo, "read-tree", tip], writing);
        await git([...fromRepo, "checkout-index", "--all", `--prefix=${tree}/`], writing);
        rmSync(checkoutIndex, { force: true });

        const run = await ctx.checkRunner({
          workspaceHostDir: tree,
          ceilingDir: home,
          command: ctx.checkCommand,
          timeoutMs: ctx.checkLimitMs,
        });
        const { changed } = await compareWithCommit(tree, tip, verifyIndex);
        const outcome = checkOutcome(ctx.checkCommand, run, changed);
        if (outcome.status === "passed") retainDependencies(tree, tip);
        return outcome;
      } finally {
        const reason = removeTree(home);
        if (reason !== null) warn(`could not remove ${home}: ${reason}`);
      }
    },

    publish: async (): Promise<PublishResult> => {
      const current = fetchedAgentState ?? (await readAgentBranch());
      const remoteBefore = await repo.readRemoteTip(remoteBranch);
      const plan = planPublish({
        branch,
        tip: current.tip,
        expected: lastKnownRemoteTip,
        remote: remoteBefore,
        branchOutcome: toPublishBranchOutcome(current),
      });

      let result: PublishResult;
      if (plan.action === "push") {
        const pushed = await gitTry(
          [...ORCHESTRATOR_GIT_FLAGS, "push", REMOTE, `${current.tip}:${remoteBranch}`],
          inRepo,
        );
        if (pushed.code === 0) {
          result = pushOutcome(branch, pushed);
        } else {
          // Re-check remote tip on push failure to distinguish tip movement from hook/permission refusals.
          const remoteAfter = await repo.readRemoteTip(remoteBranch);
          result = pushOutcome(branch, pushed, { expected: lastKnownRemoteTip, remoteAfter });
        }
      } else {
        result = plan.result;
      }

      if (shouldForgetKeptAfterPublish(result)) {
        await repo.forget(keptRef(branch));
        lastKnownRemoteTip = current.tip;
        currentAnchorTip = current.tip;
      }
      return result;
    },

    diffAgainstBase: async (): Promise<ReviewDiffContext> => {
      const { tip } = fetchedAgentState ?? (await readAgentBranch());
      const range = `${base.sha}..${tip}`;
      const [diffStat, namesRaw, diff, logRaw] = await Promise.all([
        git([...ORCHESTRATOR_GIT_FLAGS, "diff", "--stat", "--no-ext-diff", "--no-textconv", range], inRepo),
        git([...ORCHESTRATOR_GIT_FLAGS, "diff", "--name-only", "-z", "--no-ext-diff", "--no-textconv", range], inRepo),
        git([...ORCHESTRATOR_GIT_FLAGS, "diff", "--no-ext-diff", "--no-textconv", range], inRepo),
        git([...ORCHESTRATOR_GIT_FLAGS, "log", "--reverse", "--format=%B%x00", range], inRepo),
      ]);
      const changedFiles = namesRaw
        .split("\0")
        .filter((entry) => entry !== "")
        .sort();
      // Every message ends in NUL, so only the entry after the last one is not a commit.
      const commitMessages = logRaw
        .split("\0")
        .slice(0, -1)
        .map((entry) => entry.trim() || "(no commit message)")
        .filter((entry) => parseBaseRecord(entry) === null);
      return {
        baseBranch: base.branch,
        baseSha: base.sha,
        headSha: tip,
        diffStat,
        diff,
        changedFiles,
        commitMessages,
      };
    },

    runReview: async (request: AgentRunRequest): Promise<ReviewRunOutcome> => {
      const { tip } = fetchedAgentState ?? (await readAgentBranch());
      const reviewHome = realpathSync(mkdtempSync(join(paths.root, `${paths.reviewPrefix}-`)));
      const reviewDir = join(reviewHome, "repo");
      const verifyIndex = randomIndexPath(reviewHome, "review-verify-index");
      const reviewRef = `refs/factory/review/${branch}-${randomBytes(6).toString("hex")}`;
      const baseTempRef = `refs/factory/review-base/${branch}-${randomBytes(6).toString("hex")}`;
      const inReviewDir: GitOptions = { ...inRepo, cwd: reviewDir };
      const agentReadEnv: Readonly<Record<string, string>> = { ...ctx.gitEnv, GIT_NO_LAZY_FETCH: "1" };

      try {
        await git([...ORCHESTRATOR_GIT_FLAGS, "update-ref", reviewRef, tip], inRepo);
        await git([...ORCHESTRATOR_GIT_FLAGS, "update-ref", baseTempRef, base.sha], inRepo);
        await git([...ORCHESTRATOR_GIT_FLAGS, "init", "--quiet", `--initial-branch=${branch}`, reviewDir], inRepo);
        await disableRepoAutoMaintenance(reviewDir, ctx.gitEnv === undefined ? {} : { env: ctx.gitEnv });
        await git(
          [
            ...ORCHESTRATOR_GIT_FLAGS,
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-auto-maintenance",
            ctx.repoDir,
            `+${reviewRef}:refs/remotes/${REMOTE}/${branch}`,
            `+${baseTempRef}:refs/remotes/${REMOTE}/${base.branch}`,
          ],
          inReviewDir,
        );
        await git(
          [...ORCHESTRATOR_GIT_FLAGS, "checkout", "--quiet", "-B", branch, `refs/remotes/${REMOTE}/${branch}`],
          inReviewDir,
        );

        const readOnlyMounts = [...(request.readOnlyMounts ?? []), ...dependencyMounts(reviewDir, tip)];
        const run = await ctx.runAgent(reviewDir, {
          ...request,
          mode: request.mode ?? "review",
          ...(readOnlyMounts.length === 0 ? {} : { readOnlyMounts }),
        });

        // Fail-closed mutation checks: inspect working tree, HEAD symref, HEAD commit, and all branch refs.
        // The container runtime leaves an empty `node_modules` mountpoint here; git does not report empty directories.
        const mutationReasons: string[] = [];
        const { changed, added } = await compareWithCommit(reviewDir, tip, verifyIndex);
        const mutatedFiles = [...changed, ...added].sort();
        if (mutatedFiles.length > 0) {
          mutationReasons.push(`modified or added files: ${mutatedFiles.join(", ")}`);
        }

        const sym = await repo.readAgentHeadSymref(reviewDir);
        if (sym.headBranch !== branch) {
          mutationReasons.push(
            `changed HEAD from branch "${branch}" to ${sym.headBranch === null ? "detached HEAD" : `branch "${sym.headBranch}"`}`,
          );
        }

        const listedHeads = await gitTry(
          [...ORCHESTRATOR_GIT_FLAGS, "-c", "fetch.fsckObjects=true", "ls-remote", "--heads", reviewDir],
          { ...inRepo, env: agentReadEnv },
        );
        if (listedHeads.code !== 0) {
          mutationReasons.push("corrupted review repository refs");
        } else {
          const headEntries = listedHeads.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line !== "")
            .map((line) => {
              const [sha = "", ref = ""] = line.split(/\s+/);
              return { sha, ref };
            });
          const expectedRef = `refs/heads/${branch}`;
          const soleEntry = headEntries.length === 1 ? headEntries[0] : undefined;
          if (soleEntry === undefined || soleEntry.ref !== expectedRef || soleEntry.sha !== tip) {
            const summary = headEntries.map((e) => `${e.ref}@${shortSha(e.sha)}`).join(", ") || "(none)";
            mutationReasons.push(
              `mutated branch refs (expected ${expectedRef}@${shortSha(tip)}, found ${summary})`,
            );
          }
        }

        const mutated = mutationReasons.length > 0;
        return {
          run,
          mutated,
          mutatedFiles,
          ...(mutated ? { mutationDetail: `independent reviewer mutated its read-only checkout: ${mutationReasons.join("; ")}` } : {}),
        };
      } finally {
        await repo.forget(reviewRef);
        await repo.forget(baseTempRef);
        const reason = removeTree(reviewHome);
        if (reason !== null) warn(`could not remove ${reviewHome}: ${reason}`);
      }
    },

    checkBaseTip: async (): Promise<string | null> => {
      const read = await repo.readRemoteTip(`refs/heads/${base.branch}`);
      return read.ok ? read.tip : null;
    },

    close: () => {
      try {
        for (const { path, reason } of removePaths(paths)) warn(`could not remove ${path}: ${reason}`);
      } catch {
        // Reporting a leftover directory must never fail the run.
      }
      return Promise.resolve();
    },
  };
};
