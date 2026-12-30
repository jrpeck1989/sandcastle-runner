/**
 * Secret-free container check runner adapter.
 *
 * Runs project verification checks inside a fresh, hardened Docker or Podman
 * container separate from any model container, mounted only to the clean,
 * git-less checkout copy of the exact commit under verification. Zero model
 * credentials or GitHub tokens reach either the container CLI or container env.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { availableParallelism } from "node:os";
import { buildCheckContainerArgs, containerCliEnvironment } from "../core/check-container.ts";
import type { ProcessResult } from "../core/check-outcome.ts";
import {
  clampContainerResources,
  DEFAULT_CONTAINER_RESOURCES,
  type ContainerResources,
  type ContainerRuntime,
} from "../core/config-schema.ts";
import type { CheckCommandRunner } from "../core/git-workspace-port.ts";
import { runProcess } from "./process-run.ts";

export interface ContainerExecCall {
  readonly command: ContainerRuntime;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** Sent to the container CLI's standard input. Without it the input is closed. */
  readonly stdin?: string;
  /** Optional real-time callback invoked for each non-empty stdout/stderr line as it arrives. */
  readonly onLine?: (line: string) => void;
  /** Cleanup calls set this so they still run after the operator interrupted the run. */
  readonly evenIfInterrupted?: boolean;
}

export type ContainerExecFn = (call: ContainerExecCall) => Promise<ProcessResult>;

export interface ContainerCheckRunnerOptions {
  readonly runtime: ContainerRuntime;
  readonly image: string;
  readonly resources?: ContainerResources;
  /** Host CPU count used to clamp container `--cpus`. Defaults to `os.availableParallelism()`. */
  readonly availableCpus?: number;
  readonly containerWorkdir?: string;
  readonly network?: "none" | "default";
  /** Optional explicit non-secret environment variables for the check container. */
  readonly env?: Readonly<Record<string, string>>;
  readonly user?: string;
  readonly selinuxLabel?: boolean;
  /** Host environment source for allow-listed CLI vars. Defaults to `process.env`. */
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  /** Injectable command executor so unit tests run without a live Docker/Podman daemon. */
  readonly exec?: ContainerExecFn;
  /** Optional real-time callback invoked for each non-empty line emitted by the check container. */
  readonly onLine?: (line: string) => void;
  /** Timeout for forced container removal after check timeout. Defaults to 10s. */
  readonly cleanupTimeoutMs?: number;
}

const DEFAULT_CLEANUP_TIMEOUT_MS = 10_000;

/** Collects whole lines per stream, so stderr can never split a long JSON line on stdout. */
const lineCollector = (onLine?: (line: string) => void) => {
  const lines: string[] = [];
  const push = (line: string): void => {
    if (line.trim() !== "") {
      lines.push(line);
      onLine?.(line);
    }
  };
  const flushes: (() => void)[] = [];
  return {
    lines,
    stream: (): ((chunk: string) => void) => {
      let rest = "";
      flushes.push(() => {
        push(rest);
        rest = "";
      });
      return (chunk) => {
        const parts = (rest + chunk).split("\n");
        rest = parts.pop() ?? "";
        parts.forEach(push);
      };
    },
    flush: (): void => {
      for (const flush of flushes) flush();
    },
  };
};

/**
 * Argv-only process executor for invoking `docker` or `podman` without a shell.
 * Aborting `interrupt` kills the running CLI call and refuses later ones,
 * except cleanup.
 */
export const createContainerCliExec = (interrupt?: AbortSignal): ContainerExecFn =>
  ({ command, args, env, timeoutMs, stdin, onLine, evenIfInterrupted }): Promise<ProcessResult> =>
    new Promise((resolve) => {
      const signal = evenIfInterrupted === true ? undefined : interrupt;
      const interrupted = "the run was interrupted";
      if (signal?.aborted === true) {
        resolve({ lines: [], exitCode: undefined, timedOut: false, error: interrupted });
        return;
      }
      // Its own process group, so a terminal Ctrl-C reaches only the orchestrator, which then cleans up.
      const child = spawn(command, [...args], { env: { ...env }, stdio: ["pipe", "pipe", "pipe"], detached: true });
      const output = lineCollector(onLine);
      let timedOut = false;
      let settled = false;
      const finish = (exitCode: number | undefined, error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        output.flush();
        resolve({ lines: output.lines, exitCode, timedOut, ...(error === undefined ? {} : { error }) });
      };
      const onAbort = () => {
        child.kill("SIGKILL");
        finish(undefined, interrupted);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
        finish(undefined);
      }, timeoutMs);
      child.stdout.setEncoding("utf8").on("data", output.stream());
      child.stderr.setEncoding("utf8").on("data", output.stream());
      child.stdin.on("error", () => undefined);
      child.stdin.end(stdin ?? "");
      child.on("error", (error) => {
        finish(undefined, error.message);
      });
      child.on("close", (code) => {
        finish(code ?? undefined);
      });
    });

export const execContainerCli: ContainerExecFn = createContainerCliExec();

/**
 * Creates a `CheckCommandRunner` that runs every verification check inside a
 * fresh, secret-free Docker or Podman container.
 */
export const createContainerCheckRunner = (options: ContainerCheckRunnerOptions): CheckCommandRunner => {
  const exec = options.exec ?? execContainerCli;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;

  return async ({ workspaceHostDir, command, timeoutMs }) => {
    const containerName = `sandcastle-check-${randomBytes(8).toString("hex")}`;
    const resources = clampContainerResources(
      options.resources ?? DEFAULT_CONTAINER_RESOURCES,
      options.availableCpus ?? availableParallelism(),
    );
    const built = buildCheckContainerArgs({
      runtime: options.runtime,
      image: options.image,
      workspaceHostDir,
      command,
      timeoutMs,
      containerName,
      resources,
      ...(options.containerWorkdir === undefined ? {} : { containerWorkdir: options.containerWorkdir }),
      ...(options.network === undefined ? {} : { network: options.network }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.user === undefined ? {} : { user: options.user }),
      ...(options.selinuxLabel === undefined ? {} : { selinuxLabel: options.selinuxLabel }),
    });

    if (!built.ok) {
      return {
        lines: [],
        exitCode: undefined,
        timedOut: false,
        error: `refused to start check container: ${built.errors.join("; ")}`,
      };
    }

    const cliEnv = containerCliEnvironment(options.hostEnv ?? process.env);
    const delivered = { count: 0 };
    const onLine = options.onLine;
    const result = await exec({
      command: built.runtime,
      args: built.args,
      env: cliEnv,
      timeoutMs,
      ...(onLine === undefined
        ? {}
        : {
            onLine: (line) => {
              delivered.count += 1;
              onLine(line);
            },
          }),
    });
    if (delivered.count === 0 && onLine !== undefined) {
      for (const line of result.lines) onLine(line);
    }

    if (result.timedOut || (result.exitCode === undefined && result.error !== undefined)) {
      // Killing the CLI client does not always stop the daemon's container; force-remove it by name.
      await exec({
        command: built.runtime,
        args: ["rm", "-f", built.containerName],
        env: cliEnv,
        timeoutMs: cleanupTimeoutMs,
        evenIfInterrupted: true,
      });
    }

    return result;
  };
};

/**
 * Local cleared-environment check runner for simulated / offline test runs
 * where no container runtime is used.
 */
export const localProcessCheckRunner: CheckCommandRunner = ({ workspaceHostDir, ceilingDir, command, timeoutMs }) =>
  runProcess({
    cwd: workspaceHostDir,
    command,
    env: { GIT_CEILING_DIRECTORIES: ceilingDir },
    timeoutMs,
  });
