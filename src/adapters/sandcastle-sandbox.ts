/**
 * Sandcastle 0.19.0 adapter implementing the pure `SandboxRunner` port for
 * both Docker and Podman runtimes.
 *
 * Preserves all Sandcastle 0.19.0 hardening & reliability workarounds:
 * - cap-drop ALL + `--security-opt no-new-privileges`
 * - configurable memory, CPU, PIDs, read-only mounts, and egress networks
 * - POSIX `timeout` wrapping on every setup hook
 * - branch deletion when `createSandbox()` throws after creating a branch
 * - single `sandbox.close()` invocation (respecting SDK closed latch)
 * - post-close verification via `teardownLeftovers` + `forceCleanup()` fallback
 * - `idleTimeoutSeconds` positioned past `taskMs` so `withDeadline` cuts off deterministically
 * - pre-launch validation of `.sandcastle/.env` and container/agent environment isolation
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  createSandbox,
  type AgentProvider,
  type MountConfig,
  type Sandbox,
  type SandboxHooks,
} from "@ai-hero/sandcastle";
import { docker, type DockerOptions } from "@ai-hero/sandcastle/sandboxes/docker";
import { podman, type PodmanOptions } from "@ai-hero/sandcastle/sandboxes/podman";
import { runBoundedSandbox } from "../core/bounded-sandbox.ts";
import type { ContainerRuntime } from "../core/config-schema.ts";
import { checkContainerEnv, checkSecretFreeEnv } from "../core/credential-guard.ts";
import { checkSandboxEnvFile } from "../core/env-guard.ts";
import { credentialModeFromEnv, getDefaultRegistry, type CredentialMode, type HarnessRegistry } from "../core/harness-registry.ts";
import type { HarnessInvocationMode } from "../core/harness-runner.ts";
import {
  sandboxRunTimeouts,
  wrapHookCommand,
  type SandboxContainerSpec,
} from "../core/sandbox-policy.ts";
import type {
  SandboxAgentMode,
  SandboxAgentSpec,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxRunner,
} from "../core/sandbox-runner.ts";
import { teardownLeftovers } from "../core/teardown.ts";
import { forceRemoveContainer, inspectContainerExists } from "./container-runtime.ts";
import { BUILTIN_HARNESS_ADAPTERS, toSandcastleAgentProvider as bridgeHarnessAdapter } from "./harness-adapters.ts";

const execFileAsync = promisify(execFile);

const HARNESS_MODE: Readonly<Record<SandboxAgentMode, HarnessInvocationMode>> = {
  probe: "probe",
  work: "implement",
  review: "review",
};

const quietly = async (work: () => Promise<unknown>): Promise<void> => {
  try {
    await work();
  } catch {
    // Best-effort cleanup; caller verifies leftovers afterwards.
  }
};

/** Translates a pure `SandboxContainerSpec` into Sandcastle `DockerOptions` or `PodmanOptions`. */
export const toSandcastleProviderOptions = (spec: SandboxContainerSpec): DockerOptions | PodmanOptions => {
  const mounts: MountConfig[] = spec.mounts.map((mount) => ({
    hostPath: mount.source,
    sandboxPath: mount.target,
    readonly: mount.readOnly,
  }));

  const network =
    spec.egress.networkMode === "none"
      ? "none"
      : spec.egress.networkMode === "restricted" && spec.egress.networkName !== undefined
        ? spec.egress.networkName
        : undefined;

  const base = {
    imageName: spec.imageName,
    capDrop: [...spec.capDrop],
    runArgs: [...spec.runArgs],
    memory: spec.resources.memory,
    cpus: spec.resources.cpus,
    pidsLimit: spec.resources.pidsLimit,
    ...(mounts.length > 0 ? { mounts } : {}),
    ...(network !== undefined ? { network } : {}),
    ...(spec.containerUid !== undefined ? { containerUid: spec.containerUid } : {}),
    ...(spec.containerGid !== undefined ? { containerGid: spec.containerGid } : {}),
    ...(spec.selinuxLabel !== undefined ? { selinuxLabel: spec.selinuxLabel } : {}),
  };

  if (spec.runtime === "podman") {
    const podmanOptions: PodmanOptions = {
      ...base,
      ...(spec.podmanUserns !== undefined ? { userns: spec.podmanUserns } : {}),
    };
    return podmanOptions;
  }

  const dockerOptions: DockerOptions = base;
  return dockerOptions;
};

/**
 * Translates a pure `SandboxAgentSpec` into a Sandcastle `AgentProvider`. Harness
 * agents use the same hardened command builders (`BUILTIN_HARNESS_ADAPTERS`) as
 * the direct container runner, so both paths get identical flags and env.
 */
export const toSandcastleAgentProvider = (
  agent: SandboxAgentSpec,
  options: { readonly registry?: HarnessRegistry; readonly credentialMode?: CredentialMode } = {},
): AgentProvider => {
  if (agent.kind === "command") {
    return {
      name: agent.name,
      env: { ...agent.env },
      captureSessions: false,
      buildPrintCommand: ({ prompt }) => ({
        command: agent.command,
        stdin: agent.stdin ?? prompt,
      }),
      parseStreamLine: () => [],
    };
  }

  const registry = options.registry ?? getDefaultRegistry();
  const bridged = bridgeHarnessAdapter(BUILTIN_HARNESS_ADAPTERS[agent.harness], {
    harness: agent.harness,
    mode: HARNESS_MODE[agent.mode],
    modelId: agent.modelId,
    prompt: "",
    credentialMode: options.credentialMode ?? credentialModeFromEnv(registry, agent.harness, agent.env),
    env: agent.env,
    limits: agent.limits,
    registry,
    ...(agent.effort === undefined ? {} : { effort: agent.effort }),
    ...(agent.jsonSchema === undefined ? {} : { outputSchema: agent.jsonSchema }),
  });
  if (!bridged.ok) throw new Error(`Failed to prepare the ${agent.harness} command: ${bridged.detail}`);
  return bridged.provider;
};

export interface SandcastleHandleLike {
  readonly sandboxId?: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly run: (options: Parameters<Sandbox["run"]>[0]) => Promise<{ readonly completionSignal?: string }>;
  readonly close: () => Promise<{ readonly preservedWorktreePath?: string }>;
}

export interface SandcastleSandboxDeps {
  readonly createSandbox: (options: Parameters<typeof createSandbox>[0]) => Promise<SandcastleHandleLike>;
  readonly containerExists: (runtime: ContainerRuntime, id: string | undefined) => Promise<boolean>;
  readonly forceRemoveContainer: (runtime: ContainerRuntime, id: string) => Promise<void>;
  readonly worktreeExists: (path: string) => boolean;
  readonly removeWorktree: (repoDir: string, worktreePath: string) => Promise<void>;
  readonly pruneWorktrees: (repoDir: string) => Promise<void>;
  readonly deleteBranch: (repoDir: string, branch: string) => Promise<void>;
  readonly readEnvFile: (repoDir: string) => string | undefined;
  readonly now: () => number;
}

const defaultDeps: SandcastleSandboxDeps = {
  createSandbox: (options) => createSandbox(options),
  containerExists: (runtime, id) => inspectContainerExists(runtime, id),
  forceRemoveContainer: (runtime, id) => forceRemoveContainer(runtime, id),
  worktreeExists: (path) => existsSync(path),
  removeWorktree: async (repoDir, worktreePath) => {
    await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], { cwd: repoDir });
  },
  pruneWorktrees: async (repoDir) => {
    await execFileAsync("git", ["worktree", "prune"], { cwd: repoDir });
  },
  deleteBranch: async (repoDir, branch) => {
    await execFileAsync("git", ["branch", "-D", branch], { cwd: repoDir });
  },
  readEnvFile: (repoDir) => {
    const envPath = join(repoDir, ".sandcastle", ".env");
    return existsSync(envPath) ? readFileSync(envPath, "utf8") : undefined;
  },
  now: () => performance.now(),
};

const validatePreLaunchIsolation = (
  request: SandboxExecRequest,
  deps: SandcastleSandboxDeps,
  registry: HarnessRegistry | undefined,
): string[] => {
  const problems: string[] = [];
  problems.push(...checkSandboxEnvFile(deps.readEnvFile(request.repoDir), registry));

  const policy = request.spec.credentialPolicy;
  if (policy.kind === "secret-free") {
    problems.push(...checkSecretFreeEnv(request.spec.env));
    problems.push(...checkSecretFreeEnv(request.agent.env));
  } else {
    const guardOpts = policy.credentialMode !== undefined ? { credentialMode: policy.credentialMode } : {};
    problems.push(...checkContainerEnv(policy.harness, request.spec.env, guardOpts));
    problems.push(...checkContainerEnv(policy.harness, request.agent.env, guardOpts));
  }

  return problems;
};

export interface SandcastleSandboxRunnerOptions {
  readonly runtime: ContainerRuntime;
  /** The effective registry, so custom provider credentials are refused in `.sandcastle/.env` too. */
  readonly registry?: HarnessRegistry;
}

export const createSandcastleSandboxRunner = (
  options: SandcastleSandboxRunnerOptions,
  deps: SandcastleSandboxDeps = defaultDeps,
): SandboxRunner => ({
  runtime: options.runtime,

  run: async (request: SandboxExecRequest): Promise<SandboxExecResult> => {
    const lines: string[] = [];
    const runtime = request.spec.runtime;

    const result = await runBoundedSandbox({
      limits: request.limits,
      now: deps.now,
      setup: async (signal) => {
        const isolationProblems = validatePreLaunchIsolation(request, deps, options.registry);
        if (isolationProblems.length > 0) {
          throw new Error(`Sandbox environment isolation check failed: ${isolationProblems.join(" ")}`);
        }

        const providerOptions = toSandcastleProviderOptions(request.spec);
        const sandboxProvider = runtime === "podman" ? podman(providerOptions) : docker(providerOptions);

        const hooks: SandboxHooks | undefined =
          request.setupHooks !== undefined && request.setupHooks.length > 0
            ? {
                sandbox: {
                  onSandboxReady: request.setupHooks.map((command) => ({
                    command: wrapHookCommand(command, request.hookTimeoutSeconds),
                  })),
                },
              }
            : undefined;

        let sandbox: SandcastleHandleLike;
        try {
          sandbox = await deps.createSandbox({
            branch: request.branch,
            ...(request.baseBranch !== undefined ? { baseBranch: request.baseBranch } : {}),
            cwd: request.repoDir,
            sandbox: sandboxProvider,
            ...(hooks !== undefined ? { hooks } : {}),
          });
        } catch (error) {
          // Sandcastle removes the worktree on failed setup but leaves the branch behind.
          await quietly(() => deps.deleteBranch(request.repoDir, request.branch));
          throw error;
        }

        if (signal.aborted) {
          await quietly(() => sandbox.close());
          signal.throwIfAborted();
        }

        let closeInvoked = false;
        const closeOnce = async () => {
          if (closeInvoked) return { preservedWorktreePath: undefined };
          closeInvoked = true;
          return sandbox.close();
        };

        return {
          execute: async (runSignal) => {
            const timeouts = sandboxRunTimeouts(request.limits);
            const runResult = await sandbox.run({
              agent: toSandcastleAgentProvider(request.agent, {
                ...(options.registry === undefined ? {} : { registry: options.registry }),
                ...(request.spec.credentialPolicy.kind === "harness" && request.spec.credentialPolicy.credentialMode !== undefined
                  ? { credentialMode: request.spec.credentialPolicy.credentialMode }
                  : {}),
              }),
              prompt: request.prompt,
              maxIterations: request.maxIterations ?? 1,
              ...(request.completionSignals !== undefined ? { completionSignal: [...request.completionSignals] } : {}),
              idleTimeoutSeconds: timeouts.idleTimeoutSeconds,
              completionTimeoutSeconds: timeouts.completionTimeoutSeconds,
              signal: runSignal,
              logging: {
                type: "file",
                path: request.logPath ?? join(request.repoDir, ".sandcastle", "logs", `${request.branch.replace(/[^A-Za-z0-9._-]+/g, "-")}.log`),
                onAgentStreamEvent: (event) => {
                  if (event.type === "raw") {
                    lines.push(event.line);
                    request.onLine?.(event.line);
                  } else if (event.type === "text") {
                    request.onLog?.(event.message.trimEnd());
                  }
                },
              },
            });
            const completed =
              request.completionSignals === undefined || request.completionSignals.length === 0
                ? true
                : runResult.completionSignal !== undefined;
            return {
              completed,
              ...(runResult.completionSignal !== undefined ? { completionSignal: runResult.completionSignal } : {}),
              exitCode: completed ? 0 : undefined,
            };
          },

          teardown: async () => {
            const closed = await closeOnce();
            const leftovers = teardownLeftovers({
              containerExists: await deps.containerExists(runtime, sandbox.sandboxId),
              worktreeExists: deps.worktreeExists(sandbox.worktreePath),
              preservedWorktreePath: closed.preservedWorktreePath,
            });
            if (leftovers.length > 0) {
              throw new Error(`Sandcastle closed the sandbox, but ${leftovers.join(" and ")}.`);
            }
            await quietly(() => deps.deleteBranch(request.repoDir, sandbox.branch));
          },

          forceCleanup: async () => {
            if (sandbox.sandboxId !== undefined) {
              await quietly(() => deps.forceRemoveContainer(runtime, sandbox.sandboxId ?? ""));
            }
            await quietly(() => deps.removeWorktree(request.repoDir, sandbox.worktreePath));
            await quietly(() => deps.pruneWorktrees(request.repoDir));
            await quietly(() => deps.deleteBranch(request.repoDir, sandbox.branch));
            const leftovers = teardownLeftovers({
              containerExists: await deps.containerExists(runtime, sandbox.sandboxId),
              worktreeExists: deps.worktreeExists(sandbox.worktreePath),
              preservedWorktreePath: undefined,
            });
            if (leftovers.length > 0) {
              throw new Error(`Fallback cleanup could not remove everything: ${leftovers.join(" and ")}.`);
            }
          },
        };
      },
    });

    const sandboxFailed = result.outcome === "setup-failed" || result.teardown.status === "failed";

    return {
      outcome: result.outcome,
      lines,
      exitCode: result.outcome === "succeeded" ? 0 : result.exitCode,
      timedOut: result.outcome === "timed-out",
      ...(result.completionSignal !== undefined ? { completionSignal: result.completionSignal } : {}),
      sandboxFailed,
      timings: result.timings,
      teardown: result.teardown,
      diagnostics: result.diagnostics,
      ...(result.diagnostics.length > 0 ? { error: result.diagnostics.join(" ") } : {}),
    };
  },
});
