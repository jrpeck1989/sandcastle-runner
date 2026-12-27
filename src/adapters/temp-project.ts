/**
 * Throwaway real git project fixture for simulated runs and integration tests:
 * a bare remote repository, an orchestrator clone, and a maintainer clone.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  disableRepoAutoMaintenance,
  git,
  GIT_NO_AUTO_MAINTENANCE_FLAGS,
  gitTry,
  type GitOptions,
} from "./git.ts";

/** Keeps a developer's personal git config (e.g. GPG signing) out of isolated tests by default. */
export const ISOLATED_GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } as const;

const PERSON = ["-c", "user.name=A Maintainer", "-c", "user.email=maintainer@example.invalid"] as const;

export interface RemoteCommit {
  readonly sha: string;
  readonly subject: string;
  readonly message: string;
}

export interface TempProject {
  readonly root: string;
  readonly remoteDir: string;
  readonly repoDir: string;
  readonly personDir: string;
  readonly worktreeRoot: string;
  readonly checkCommand: string;
  readonly gitEnv: Readonly<Record<string, string>>;
  readonly remoteTip: (branch: string) => Promise<string>;
  readonly remoteHas: (branch: string) => Promise<boolean>;
  readonly remoteLog: (branch: string, since: string) => Promise<RemoteCommit[]>;
  readonly pushAsPerson: (branch: string, file: string, content: string, options?: { from?: string }) => Promise<string>;
  readonly gitAsPerson: (args: readonly string[], stdin?: string) => Promise<string>;
  readonly cleanup: () => void;
}

const FILES: Record<string, string> = {
  "README.md": "# Greeting tools\n\nA tiny project for simulated runner checks.\n",
  "AGENTS.md": "# Greeting tools\n\nRun `sh check.sh` before you commit. It runs every script in `tests/`.\n",
  "check.sh": '#!/bin/sh\nset -eu\nfor t in tests/*.sh; do\n  sh "$t" || { echo "FAILED: $t"; exit 1; }\ndone\necho "all checks passed"\n',
  "tests/smoke.sh": "#!/bin/sh\ntest -f README.md\n",
};

export interface CreateTempProjectOptions {
  /** Override git env (e.g., to test with a realistic global git config file). */
  readonly gitEnv?: Readonly<Record<string, string>>;
}

export const createTempProject = async (options: CreateTempProjectOptions = {}): Promise<TempProject> => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-temp-project-"));
  const remoteDir = join(root, "origin.git");
  const repoDir = join(root, "orchestrator");
  const personDir = join(root, "person");
  const gitEnv = options.gitEnv ?? ISOLATED_GIT_ENV;
  const setupAt = (cwd: string): GitOptions => ({ cwd, env: ISOLATED_GIT_ENV });

  await git([...GIT_NO_AUTO_MAINTENANCE_FLAGS, "init", "--quiet", "--bare", "--initial-branch=main", remoteDir], setupAt(root));
  await disableRepoAutoMaintenance(remoteDir, { env: ISOLATED_GIT_ENV });
  // Keep the simulated remote server's hooks independent of any client-side global core.hooksPath.
  await git([...GIT_NO_AUTO_MAINTENANCE_FLAGS, "config", "core.hooksPath", join(remoteDir, "hooks")], setupAt(remoteDir));
  await git(
    [...GIT_NO_AUTO_MAINTENANCE_FLAGS, "clone", "--quiet", ...GIT_NO_AUTO_MAINTENANCE_FLAGS, remoteDir, personDir],
    setupAt(root),
  );
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(personDir, path)), { recursive: true });
    writeFileSync(join(personDir, path), content);
  }
  await git([...GIT_NO_AUTO_MAINTENANCE_FLAGS, "checkout", "--quiet", "-B", "main"], setupAt(personDir));
  await git([...GIT_NO_AUTO_MAINTENANCE_FLAGS, "add", "--all"], setupAt(personDir));
  await git([...GIT_NO_AUTO_MAINTENANCE_FLAGS, ...PERSON, "commit", "--quiet", "-m", "Start the greeting tools project"], setupAt(personDir));
  await git([...GIT_NO_AUTO_MAINTENANCE_FLAGS, "push", "--quiet", "origin", "main"], setupAt(personDir));
  await git(
    [...GIT_NO_AUTO_MAINTENANCE_FLAGS, "clone", "--quiet", ...GIT_NO_AUTO_MAINTENANCE_FLAGS, remoteDir, repoDir],
    setupAt(root),
  );

  const remoteTip = (branch: string) => git(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], setupAt(remoteDir));

  return {
    root,
    remoteDir,
    repoDir,
    personDir,
    worktreeRoot: join(root, "worktrees"),
    checkCommand: "sh check.sh",
    gitEnv,
    remoteTip,
    remoteHas: async (branch) =>
      (await gitTry(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], setupAt(remoteDir))).code === 0,
    remoteLog: async (branch, since) => {
      const out = await git(["log", "--format=%H%x1f%s%x1f%B%x00", `${since}..refs/heads/${branch}`], setupAt(remoteDir));
      return out
        .split("\0")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "")
        .map((entry) => {
          const [sha = "", subject = "", message = ""] = entry.split("\x1f");
          return { sha, subject, message };
        });
    },
    pushAsPerson: async (branch, file, content, pushOptions = {}) => {
      await git([...GIT_NO_AUTO_MAINTENANCE_FLAGS, "fetch", "--quiet", "--prune", "--no-auto-maintenance", "origin"], setupAt(personDir));
      const exists =
        (await gitTry(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], setupAt(personDir))).code === 0;
      await git(
        [...GIT_NO_AUTO_MAINTENANCE_FLAGS, "checkout", "--quiet", "-B", branch, exists ? `origin/${branch}` : (pushOptions.from ?? "origin/main")],
        setupAt(personDir),
      );
      mkdirSync(dirname(join(personDir, file)), { recursive: true });
      writeFileSync(join(personDir, file), content);
      await git([...GIT_NO_AUTO_MAINTENANCE_FLAGS, "add", "--all"], setupAt(personDir));
      await git([...GIT_NO_AUTO_MAINTENANCE_FLAGS, ...PERSON, "commit", "--quiet", "-m", `Change ${file} by hand`], setupAt(personDir));
      await git([...GIT_NO_AUTO_MAINTENANCE_FLAGS, "push", "--quiet", "origin", `${branch}:${branch}`], setupAt(personDir));
      return remoteTip(branch);
    },
    gitAsPerson: (args, stdin) =>
      git([...GIT_NO_AUTO_MAINTENANCE_FLAGS, ...PERSON, ...args], { ...setupAt(personDir), ...(stdin === undefined ? {} : { stdin }) }),
    cleanup: () => {
      rmSync(root, { recursive: true, force: true });
    },
  };
};
