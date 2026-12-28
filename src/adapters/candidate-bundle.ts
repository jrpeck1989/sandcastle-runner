/**
 * Hardened git bundle transport between Plan & Claim, Engineer, and Publish:
 *
 * - `unpackEngineerOrigin`: unpacks `repo-base.bundle` (and optional prior
 *   `candidate.bundle` in provider-separated runs) into a disposable bare local
 *   remote + orchestrator clone so Engineer runs with ZERO GitHub credentials.
 * - `exportCandidateBundle`: atomically bundles `refs/heads/<branch>` from the
 *   local bare origin into `candidate.bundle`.
 * - `importAndPushCandidateBundle`: imports `candidate.bundle` with
 *   `fetch.fsckObjects=true` and `GIT_NO_LAZY_FETCH=1`, verifies exact head SHA,
 *   planned-base first-parent ancestry, and non-drifted remote base, then
 *   pushes to `refs/heads/<branch>` WITHOUT `--force` before PR publication.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { errorMessage } from "../core/bounded-sandbox.ts";
import { shortSha } from "../core/primitives.ts";
import {
  disableRepoAutoMaintenance,
  GIT_NO_AUTO_MAINTENANCE_FLAGS,
  gitTry,
  type GitOptions,
} from "./git.ts";
import { ORCHESTRATOR_GIT_FLAGS } from "./git-workspace.ts";
import { savePublishedHead } from "./published-head.ts";
import { removeTree } from "./remove-tree.ts";

const SHA_40 = /^[0-9a-f]{40}$/;

const BUNDLE_FETCH_FLAGS = [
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

/**
 * Builds git `http.extraHeader` basic-auth env vars for `http(s)://` remotes.
 * Never passes tokens in CLI arguments, URLs, or `.git/config`.
 */
export const gitHttpAuthEnv = (
  token: string | undefined,
  remoteUrl?: string,
): Readonly<Record<string, string>> => {
  const trimmed = token?.trim() ?? "";
  if (trimmed === "") return {};
  if (remoteUrl !== undefined && !/^https?:\/\//i.test(remoteUrl)) return {};
  const auth = Buffer.from(`x-access-token:${trimmed}`, "utf8").toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`,
  };
};

const tipOf = async (ref: string, cwd: string): Promise<string | null> => {
  const res = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd });
  const sha = res.code === 0 ? res.stdout.trim() : "";
  return SHA_40.test(sha) ? sha : null;
};

/**
 * Verifies that `headSha` strictly descends from `baseSha` along first-parent
 * commit lineage (rejecting unrelated histories, missing base commits, empty
 * branches, and history-replacement merges where `baseSha` is only a second parent).
 */
export const verifyFirstParentDescendant = async (
  cwd: string,
  baseSha: string,
  headSha: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> => {
  if (!SHA_40.test(baseSha) || !SHA_40.test(headSha)) {
    return { ok: false, reason: "baseSha and headSha must be full 40-hex commit SHAs" };
  }
  const hasBase = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "cat-file", "-e", `${baseSha}^{commit}`], { cwd });
  if (hasBase.code !== 0) {
    return { ok: false, reason: `planned base commit ${shortSha(baseSha)} is not present in the bundle object store` };
  }
  if (headSha === baseSha) {
    return { ok: false, reason: `candidate head ${shortSha(headSha)} has no commits beyond planned base ${shortSha(baseSha)}` };
  }
  const ancestor = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "merge-base", "--is-ancestor", baseSha, headSha], { cwd });
  if (ancestor.code !== 0) {
    return {
      ok: false,
      reason: `candidate head ${shortSha(headSha)} does not descend from planned base commit ${shortSha(baseSha)}`,
    };
  }
  const log = await gitTry(
    [...ORCHESTRATOR_GIT_FLAGS, "log", "--first-parent", "--format=%P", `${baseSha}..${headSha}`],
    { cwd },
  );
  if (log.code !== 0 || log.stdout.trim() === "") {
    return {
      ok: false,
      reason: `candidate head ${shortSha(headSha)} has no first-parent path back to planned base ${shortSha(baseSha)}`,
    };
  }
  const lines = log.stdout.replace(/\n$/, "").split("\n");
  const oldestParents = lines.at(-1)?.trim() ?? "";
  const [firstParent] = oldestParents.split(/\s+/);
  if (firstParent !== baseSha) {
    return {
      ok: false,
      reason: `candidate head ${shortSha(headSha)} does not descend along first-parent lineage from planned base ${shortSha(baseSha)}`,
    };
  }
  return { ok: true };
};

export interface UnpackEngineerOriginOptions {
  readonly workDir: string;
  readonly baseBundlePath: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly candidateBundlePath?: string;
  readonly branch?: string;
  readonly expectedHeadSha?: string;
}

export type UnpackEngineerOriginResult =
  | { readonly ok: true; readonly originDir: string; readonly repoDir: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Unpacks `repo-base.bundle` (and optional prior `candidate.bundle`) into a
 * local bare `origin.git` and orchestrator `repo` clone for offline Engineer
 * execution.
 */
export const unpackEngineerOrigin = async (
  options: UnpackEngineerOriginOptions,
): Promise<UnpackEngineerOriginResult> => {
  const { workDir, baseBundlePath, baseBranch, baseSha, candidateBundlePath, branch, expectedHeadSha } = options;
  if (!existsSync(baseBundlePath)) {
    return { ok: false, reason: `Base bundle not found at "${baseBundlePath}".` };
  }
  mkdirSync(workDir, { recursive: true });
  const originDir = join(workDir, "origin.git");
  const repoDir = join(workDir, "repo");

  const init = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "init", "--quiet", "--bare", `--initial-branch=${baseBranch}`, originDir], {
    cwd: workDir,
  });
  if (init.code !== 0) {
    return { ok: false, reason: `Failed to initialise local Engineer origin: ${init.stderr.trim()}` };
  }
  try {
    await disableRepoAutoMaintenance(originDir);
  } catch (error) {
    return { ok: false, reason: `Failed to configure local Engineer origin: ${errorMessage(error)}` };
  }

  const fetchOpts: GitOptions = { cwd: originDir, env: { GIT_NO_LAZY_FETCH: "1" } };
  const baseRef = `refs/heads/${baseBranch}`;
  const fetchedBase = await gitTry([...BUNDLE_FETCH_FLAGS, baseBundlePath, `${baseRef}:${baseRef}`], fetchOpts);
  if (fetchedBase.code !== 0) {
    return {
      ok: false,
      reason: `Failed to unpack base bundle "${baseBundlePath}" for ${baseBranch}: ${fetchedBase.stderr.trim()}`,
    };
  }
  const actualBaseSha = await tipOf(baseRef, originDir);
  if (actualBaseSha !== baseSha) {
    return {
      ok: false,
      reason: `Base bundle ${baseBranch} tip ${actualBaseSha ?? "(missing)"} does not match planned base ${baseSha}.`,
    };
  }

  if (candidateBundlePath !== undefined && existsSync(candidateBundlePath) && branch !== undefined) {
    const branchRef = `refs/heads/${branch}`;
    const fetchedCand = await gitTry([...BUNDLE_FETCH_FLAGS, candidateBundlePath, `${branchRef}:${branchRef}`], fetchOpts);
    if (fetchedCand.code !== 0) {
      return {
        ok: false,
        reason: `Failed to unpack prior candidate bundle "${candidateBundlePath}": ${fetchedCand.stderr.trim()}`,
      };
    }
    const actualHead = await tipOf(branchRef, originDir);
    if (actualHead === null) {
      return { ok: false, reason: `Prior candidate bundle does not contain ${branchRef}.` };
    }
    if (expectedHeadSha !== undefined && actualHead !== expectedHeadSha) {
      return {
        ok: false,
        reason: `Prior candidate bundle tip ${shortSha(actualHead)} does not match checkpoint head ${shortSha(expectedHeadSha)}.`,
      };
    }
    const ancestry = await verifyFirstParentDescendant(originDir, baseSha, actualHead);
    if (!ancestry.ok) {
      return { ok: false, reason: `Prior candidate bundle failed ancestry check: ${ancestry.reason}.` };
    }
  }

  // Disabling auto-maintenance/GC on both `originDir` and `repoDir` (instead of
  // `--no-local`, which forces full repacking via upload-pack on large repos and
  // would not protect fetch/push/cleanup) keeps local clones fast and race-free.
  const cloned = await gitTry(
    [
      ...ORCHESTRATOR_GIT_FLAGS,
      "clone",
      "--quiet",
      "--branch",
      baseBranch,
      ...GIT_NO_AUTO_MAINTENANCE_FLAGS,
      originDir,
      repoDir,
    ],
    { cwd: workDir },
  );
  if (cloned.code !== 0) {
    return { ok: false, reason: `Failed to clone local Engineer origin: ${cloned.stderr.trim()}` };
  }

  return { ok: true, originDir, repoDir };
};

export interface ExportCandidateBundleOptions {
  readonly originDir: string;
  readonly branch: string;
  readonly bundlePath: string;
}

export type ExportCandidateBundleResult =
  | { readonly ok: true; readonly headSha: string }
  | { readonly ok: false; readonly reason: string };

/** Atomically exports `refs/heads/<branch>` from the local bare origin into `candidate.bundle`. */
export const exportCandidateBundle = async (
  options: ExportCandidateBundleOptions,
): Promise<ExportCandidateBundleResult> => {
  const { originDir, branch, bundlePath } = options;
  const branchRef = `refs/heads/${branch}`;
  const headSha = await tipOf(branchRef, originDir);
  if (headSha === null) {
    return { ok: false, reason: `Branch "${branch}" was not found in local Engineer origin.` };
  }
  mkdirSync(dirname(bundlePath), { recursive: true });
  const tempPath = `${bundlePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const created = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "bundle", "create", tempPath, branchRef], {
      cwd: originDir,
    });
    if (created.code !== 0) {
      rmSync(tempPath, { force: true });
      return { ok: false, reason: `Failed to create candidate.bundle: ${created.stderr.trim()}` };
    }
    renameSync(tempPath, bundlePath);
    return { ok: true, headSha };
  } catch (error) {
    rmSync(tempPath, { force: true });
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
};

export interface ImportAndPushCandidateBundleOptions {
  readonly bundlePath: string;
  readonly baseBundlePath?: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly defaultBranch?: string;
  readonly expectedHeadSha: string;
  readonly remoteUrl: string;
  /** Short-lived publish token (passed only via git env for http(s) remotes, never CLI args/URL). */
  readonly token?: string;
  /** Also save the pushed head under its own ref, so a stacked branch is still recognised after GitHub rebases it. */
  readonly saveHead?: boolean;
}

export type ImportAndPushFailureCode =
  | "bundle-missing"
  | "bundle-invalid"
  | "head-mismatch"
  | "ancestry-invalid"
  | "base-drift"
  | "refused-branch"
  | "push-rejected";

export type ImportAndPushCandidateBundleResult =
  | {
      readonly ok: true;
      readonly headSha: string;
      /** Why the pushed head could not be saved. The branch itself was pushed. */
      readonly saveHeadProblem?: string;
    }
  | { readonly ok: false; readonly code: ImportAndPushFailureCode; readonly reason: string };

/**
 * Imports `candidate.bundle` into a fresh disposable bare repository, verifies
 * exact head SHA and first-parent ancestry from the planned base commit, checks
 * remote base tip, and pushes `expectedHeadSha:refs/heads/<branch>` WITHOUT force.
 */
export const importAndPushCandidateBundle = async (
  options: ImportAndPushCandidateBundleOptions,
): Promise<ImportAndPushCandidateBundleResult> => {
  const { bundlePath, baseBundlePath, branch, baseBranch, baseSha, defaultBranch, expectedHeadSha, remoteUrl, token } =
    options;

  if (branch === baseBranch || (defaultBranch !== undefined && branch === defaultBranch)) {
    return {
      ok: false,
      code: "refused-branch",
      reason: `Refused to push candidate bundle onto protected/base branch "${branch}".`,
    };
  }
  if (!existsSync(bundlePath)) {
    return {
      ok: false,
      code: "bundle-missing",
      reason: `Candidate bundle not found at "${bundlePath}".`,
    };
  }
  if (!SHA_40.test(baseSha) || !SHA_40.test(expectedHeadSha)) {
    return {
      ok: false,
      code: "bundle-invalid",
      reason: "Planned baseSha and expectedHeadSha must be 40-hex commit SHAs.",
    };
  }

  const tempRepo = mkdtempSync(join(tmpdir(), "sandcastle-publish-bundle-"));
  try {
    const init = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "init", "--quiet", "--bare", tempRepo], { cwd: tempRepo });
    if (init.code !== 0) {
      return { ok: false, code: "bundle-invalid", reason: `Failed to initialise publish staging repo: ${init.stderr.trim()}` };
    }
    try {
      await disableRepoAutoMaintenance(tempRepo);
    } catch (error) {
      return { ok: false, code: "bundle-invalid", reason: `Failed to configure publish staging repo: ${errorMessage(error)}` };
    }

    const bundleEnv: GitOptions = { cwd: tempRepo, env: { GIT_NO_LAZY_FETCH: "1" } };

    // If the planned base bundle is also present, import it under a staging ref and verify it matches baseSha.
    if (baseBundlePath !== undefined && existsSync(baseBundlePath)) {
      const baseStagingRef = "refs/sandcastle/planned-base";
      const fetchedBase = await gitTry(
        [...BUNDLE_FETCH_FLAGS, baseBundlePath, `refs/heads/${baseBranch}:${baseStagingRef}`],
        bundleEnv,
      );
      if (fetchedBase.code !== 0) {
        return {
          ok: false,
          code: "bundle-invalid",
          reason: `Failed to import planned base bundle: ${fetchedBase.stderr.trim()}`,
        };
      }
      const stagedBase = await tipOf(baseStagingRef, tempRepo);
      if (stagedBase !== baseSha) {
        return {
          ok: false,
          code: "base-drift",
          reason: `Base bundle tip ${stagedBase ?? "(missing)"} does not match planned base ${baseSha}.`,
        };
      }
    }

    const branchRef = `refs/heads/${branch}`;
    const fetchedCandidate = await gitTry(
      [...BUNDLE_FETCH_FLAGS, bundlePath, `${branchRef}:${branchRef}`],
      bundleEnv,
    );
    if (fetchedCandidate.code !== 0) {
      return {
        ok: false,
        code: "bundle-invalid",
        reason: `Failed to import candidate.bundle for ${branchRef}: ${fetchedCandidate.stderr.trim()}`,
      };
    }

    const importedHead = await tipOf(branchRef, tempRepo);
    if (importedHead !== expectedHeadSha) {
      return {
        ok: false,
        code: "head-mismatch",
        reason: `Imported candidate.bundle tip ${importedHead ?? "(missing)"} does not match approved head ${expectedHeadSha}.`,
      };
    }

    const ancestry = await verifyFirstParentDescendant(tempRepo, baseSha, importedHead);
    if (!ancestry.ok) {
      return { ok: false, code: "ancestry-invalid", reason: ancestry.reason };
    }

    const authEnv = gitHttpAuthEnv(token, remoteUrl);
    const remoteOpts: GitOptions = {
      cwd: tempRepo,
      ...(Object.keys(authEnv).length === 0 ? {} : { env: authEnv }),
    };

    // Refuse before pushing if the remote base branch was deleted or moved away from the planned base commit.
    const remoteBase = await gitTry(
      [...ORCHESTRATOR_GIT_FLAGS, "ls-remote", remoteUrl, `refs/heads/${baseBranch}`],
      remoteOpts,
    );
    if (remoteBase.code !== 0) {
      return {
        ok: false,
        code: "push-rejected",
        reason: `Failed to inspect remote base branch "${baseBranch}": ${remoteBase.stderr.trim()}`,
      };
    }
    const remoteBaseSha = remoteBase.stdout.trim().split(/\s+/)[0] ?? "";
    if (!SHA_40.test(remoteBaseSha)) {
      return {
        ok: false,
        code: "base-drift",
        reason: `Remote base branch "${baseBranch}" no longer exists on the remote (planned base ${shortSha(baseSha)}).`,
      };
    }
    if (remoteBaseSha !== baseSha) {
      return {
        ok: false,
        code: "base-drift",
        reason: `Remote base branch "${baseBranch}" moved to ${shortSha(remoteBaseSha)}, away from planned base ${shortSha(baseSha)}.`,
      };
    }

    // Strict non-force push: never passes --force, --force-with-lease, or a leading `+`.
    const pushed = await gitTry(
      [...ORCHESTRATOR_GIT_FLAGS, "push", "--quiet", remoteUrl, `${importedHead}:${branchRef}`],
      remoteOpts,
    );
    if (pushed.code !== 0) {
      return {
        ok: false,
        code: "push-rejected",
        reason: `Non-force push of ${branch}@${shortSha(importedHead)} failed: ${pushed.stderr.trim() || `git push exited ${String(pushed.code)}`}`,
      };
    }

    if (options.saveHead === true) {
      try {
        await savePublishedHead({ ...remoteOpts, cwd: tempRepo, remote: remoteUrl, branch, sha: importedHead });
      } catch (error) {
        return { ok: true, headSha: importedHead, saveHeadProblem: errorMessage(error) };
      }
    }
    return { ok: true, headSha: importedHead };
  } finally {
    removeTree(tempRepo);
  }
};
