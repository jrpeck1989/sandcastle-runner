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
import { buildCheckContainerArgs, containerCliEnvironment } from "../core/check-container.ts";
import type { ProcessResult } from "../core/check-outcome.ts";
import type { ContainerResources, ContainerRuntime } from "../core/config-schema.ts";
import type { CheckCommandRunner } from "../core/git-workspace-port.ts";
import { runProcess } from "./process-run.ts";

export interface ContainerExecCall {
  readonly command: ContainerRuntime;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export type ContainerExecFn = (call: ContainerExecCall) => Promise<ProcessResult>;

export interface ContainerCheckRunnerOptions {
  readonly runtime: ContainerRuntime;
  readonly image: string;
  readonly resources?: ContainerResources;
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
  /** Timeout for forced container removal after check timeout. Defaults to 10s. */
  readonly cleanupTimeoutMs?: number;
}

const DEFAULT_CLEANUP_TIMEOUT_MS = 10_000;

/** Default argv-only process executor for invoking `docker` or `podman` without a shell. */
export const execContainerCli: ContainerExecFn = ({ command, args, env, timeoutMs }): Promise<ProcessResult> =>
  new Promise((resolve) => {
    const child = spawn(command, [...args], {
      env: { ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let timedOut = false;
    let settled = false;
    const finish = (exitCode: number | undefined, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const lines = out.split("\n").filter((line) => line.trim() !== "");
      resolve({
        lines,
        exitCode,
        timedOut,
        ...(error === undefined ? {} : { error }),
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      finish(undefined);
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.on("error", (error) => {
      finish(undefined, error.message);
    });
    child.on("close", (code) => {
      finish(code ?? undefined);
    });
  });

/**
 * Creates a `CheckCommandRunner` that runs every verification check inside a
 * fresh, secret-free Docker or Podman container.
 */
export const createContainerCheckRunner = (options: ContainerCheckRunnerOptions): CheckCommandRunner => {
  const exec = options.exec ?? execContainerCli;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;

  return async ({ workspaceHostDir, command, timeoutMs }) => {
    const containerName = `sandcastle-check-${randomBytes(8).toString("hex")}`;
    const built = buildCheckContainerArgs({
      runtime: options.runtime,
      image: options.image,
      workspaceHostDir,
      command,
      timeoutMs,
      containerName,
      ...(options.resources === undefined ? {} : { resources: options.resources }),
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
    const result = await exec({
      command: built.runtime,
      args: built.args,
      env: cliEnv,
      timeoutMs,
    });

    if (result.timedOut) {
      // Killing the CLI client does not always stop the daemon's container; force-remove it by name.
      await exec({
        command: built.runtime,
        args: ["rm", "-f", built.containerName],
        env: cliEnv,
        timeoutMs: cleanupTimeoutMs,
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
