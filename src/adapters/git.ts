/**
 * Runs git with no terminal prompts and an allow-listed POSIX host environment.
 * Arguments are always passed as an array — never through a shell.
 */
import { spawn } from "node:child_process";
import { gitEnvironment } from "../core/git-env.ts";

export interface GitOptions {
  readonly cwd: string;
  /** Extra environment variables passed to git on top of the allow-listed host variables. */
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string;
}

export interface GitResult {
  readonly code: number;
  /** Raw stdout from git (preserves meaningful leading whitespace). */
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Config overrides that disable automatic background maintenance and GC so
 * disposable repositories are never repacked mid-clone, mid-fetch, mid-push,
 * or mid-cleanup (Git 2.54+ defaults to geometric auto-repacking after fetch).
 */
export const GIT_NO_AUTO_MAINTENANCE_CONFIG = [
  ["maintenance.auto", "false"],
  ["maintenance.autoDetach", "false"],
  ["gc.auto", "0"],
  ["gc.autoDetach", "false"],
  ["receive.autogc", "false"],
] as const;

/** CLI `-c key=value` flags that disable automatic git maintenance and GC. */
export const GIT_NO_AUTO_MAINTENANCE_FLAGS: readonly string[] = GIT_NO_AUTO_MAINTENANCE_CONFIG.flatMap(
  ([key, value]) => ["-c", `${key}=${value}`],
);

/** Runs git and returns its exit code and output without throwing on non-zero exit. */
export const gitTry = (args: readonly string[], { cwd, env, stdin }: GitOptions): Promise<GitResult> =>
  new Promise((resolve, reject) => {
    const child = spawn("git", [...args], {
      cwd,
      env: gitEnvironment(process.env, env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    // Git may exit before consuming stdin; ignore EPIPE and report git's exit code.
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin ?? "");
  });

/**
 * Runs git and returns stdout with trailing whitespace trimmed, or throws with
 * git's error message on non-zero exit.
 */
export const git = async (args: readonly string[], options: GitOptions): Promise<string> => {
  const result = await gitTry(args, options);
  if (result.code !== 0) {
    const subcommand = args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? "";
    throw new Error(`git ${subcommand} failed: ${result.stderr.trim() || `exit code ${String(result.code)}`}`);
  }
  return result.stdout.trimEnd();
};

/**
 * Persists auto-maintenance and auto-GC opt-outs into a disposable repository's
 * local git config so even git invocations without `-c` flags (such as
 * `git-receive-pack`, `git-upload-pack`, or agent commands) never spawn
 * background repacking on it.
 */
export const disableRepoAutoMaintenance = async (
  repoDir: string,
  options: Omit<GitOptions, "cwd"> = {},
): Promise<void> => {
  for (const [key, value] of GIT_NO_AUTO_MAINTENANCE_CONFIG) {
    await git(["-c", "core.hooksPath=/dev/null", ...GIT_NO_AUTO_MAINTENANCE_FLAGS, "config", "--local", key, value], {
      ...options,
      cwd: repoDir,
    });
  }
};
