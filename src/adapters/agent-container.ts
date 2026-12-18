/**
 * `SandboxRunner` that runs a harness with a plain `docker run` / `podman run`
 * on the directory it is given.
 *
 * Sandcastle's own sandboxes either copy the repository into a second worktree
 * (so commits never reach the engine's disposable clone) or run host-side git
 * inside the mounted directory (so agent-written git config would reach the
 * host). Neither fits `gitWorkspace`, whose rule is that the orchestrator never
 * trusts the agent's clone.
 */
import { randomBytes } from "node:crypto";
import { AGENT_WORKSPACE_DIR, buildAgentContainerArgs, CONTAINER_START_FAILED } from "../core/agent-container.ts";
import type { TeardownReport } from "../core/bounded-sandbox.ts";
import { containerCliEnvironment } from "../core/check-container.ts";
import type { ContainerRuntime } from "../core/config-schema.ts";
import { checkContainerEnv, checkSecretFreeEnv } from "../core/credential-guard.ts";
import {
  getDefaultRegistry,
  type CredentialMode,
  type HarnessId,
  type HarnessRegistry,
} from "../core/harness-registry.ts";
import type { HarnessInvocationMode } from "../core/harness-runner.ts";
import type {
  SandboxAgentMode,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxRunner,
} from "../core/sandbox-runner.ts";
import { execContainerCli, type ContainerExecFn } from "./check-container.ts";
import { BUILTIN_HARNESS_ADAPTERS } from "./harness-adapters.ts";

export interface ContainerSandboxRunnerOptions {
  readonly runtime: ContainerRuntime;
  readonly exec?: ContainerExecFn;
  /** Source of the allow-listed variables the container CLI itself needs. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  /** `uid:gid`; see `hostContainerUser`. */
  readonly user?: string;
}

/**
 * On Linux a bind mount keeps host ownership, so the container must run as the
 * host user. Docker Desktop and Podman machines on macOS map ownership themselves.
 */
export const hostContainerUser = (
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = process.getuid?.(),
  gid: number | undefined = process.getgid?.(),
): string | undefined =>
  platform === "linux" && uid !== undefined && gid !== undefined && uid !== 0 ? `${String(uid)}:${String(gid)}` : undefined;

const HARNESS_MODE: Readonly<Record<SandboxAgentMode, HarnessInvocationMode>> = {
  probe: "probe",
  work: "implement",
  review: "review",
};

type AgentCommand =
  | {
      readonly ok: true;
      readonly command: string;
      readonly stdin: string;
      readonly env: Readonly<Record<string, string>>;
    }
  | { readonly ok: false; readonly detail: string };

const inferCredentialMode = (
  harness: HarnessId,
  env: Readonly<Record<string, string>>,
  explicitMode?: CredentialMode,
  registry: HarnessRegistry = getDefaultRegistry(),
): CredentialMode => {
  if (explicitMode !== undefined) return explicitMode;
  const def = registry.harnesses[harness];
  for (const mode of def.supportedCredentialModes) {
    const slot = def.credentials[mode];
    if (slot !== undefined && (env[slot.containerEnvVar] ?? "").trim() !== "") {
      return mode;
    }
  }
  return def.defaultCredentialMode;
};

const commandFor = ({ agent, prompt, spec }: SandboxExecRequest): AgentCommand => {
  if (agent.kind === "command") {
    return { ok: true, command: agent.command, stdin: agent.stdin ?? prompt, env: agent.env };
  }
  const policy = spec.credentialPolicy;
  const mergedInputEnv = { ...spec.env, ...agent.env };
  const credentialMode = inferCredentialMode(
    agent.harness,
    mergedInputEnv,
    policy.kind === "harness" ? policy.credentialMode : undefined,
  );
  const prepared = BUILTIN_HARNESS_ADAPTERS[agent.harness].prepareCommand({
    harness: agent.harness,
    mode: HARNESS_MODE[agent.mode],
    modelId: agent.modelId,
    prompt,
    credentialMode,
    env: agent.env,
    limits: agent.limits,
    ...(agent.effort === undefined ? {} : { effort: agent.effort }),
    ...(agent.jsonSchema === undefined ? {} : { outputSchema: agent.jsonSchema }),
  });
  return prepared.ok
    ? {
        ok: true,
        command: prepared.prepared.command,
        stdin: prepared.prepared.stdin ?? prompt,
        env: prepared.prepared.env,
      }
    : { ok: false, detail: prepared.detail };
};

const envIsolationProblems = (
  policy: SandboxExecRequest["spec"]["credentialPolicy"],
  env: Readonly<Record<string, string>>,
): string[] => {
  if (policy.kind === "secret-free") return checkSecretFreeEnv(env);
  const options = policy.credentialMode === undefined ? {} : { credentialMode: policy.credentialMode };
  return checkContainerEnv(policy.harness, env, options);
};

const isolationProblems = ({ spec, agent }: SandboxExecRequest): string[] => [
  ...envIsolationProblems(spec.credentialPolicy, spec.env),
  ...envIsolationProblems(spec.credentialPolicy, agent.env),
];

const notStarted = (error: string, setupMs = 0): SandboxExecResult => ({
  outcome: "setup-failed",
  lines: [],
  exitCode: undefined,
  timedOut: false,
  sandboxFailed: true,
  timings: { setupMs },
  teardown: { status: "skipped", reason: "the container did not start" },
  diagnostics: [error],
  error,
});

export const createContainerSandboxRunner = (options: ContainerSandboxRunnerOptions): SandboxRunner => {
  const exec = options.exec ?? execContainerCli;

  return {
    runtime: options.runtime,
    run: async (request) => {
      const { spec, limits } = request;
      const problems = isolationProblems(request);
      if (spec.mounts.some(({ target }) => `${AGENT_WORKSPACE_DIR}/`.startsWith(`${target.replace(/\/+$/, "")}/`))) {
        problems.push(`A configured mount would cover the repository at ${AGENT_WORKSPACE_DIR}.`);
      }
      if (problems.length > 0) return notStarted(`Refused to start the agent container: ${problems.join(" ")}`);
      const agent = commandFor(request);
      if (!agent.ok) return notStarted(agent.detail);

      const env = { ...spec.env, ...request.agent.env, ...agent.env };
      const mergedProblems = envIsolationProblems(spec.credentialPolicy, env);
      if (mergedProblems.length > 0) {
        return notStarted(`Refused to start the agent container: ${mergedProblems.join(" ")}`);
      }
      const containerName = `sandcastle-agent-${randomBytes(8).toString("hex")}`;
      const cliEnv = containerCliEnvironment(options.hostEnv);
      const started = performance.now();
      const run = await exec({
        command: spec.runtime,
        args: buildAgentContainerArgs({
          spec,
          workspaceHostDir: request.repoDir,
          containerName,
          envNames: Object.keys(env),
          ...(options.user === undefined ? {} : { user: options.user }),
          ...(request.setupHooks === undefined ? {} : { setupHooks: request.setupHooks }),
          ...(request.hookTimeoutSeconds === undefined ? {} : { hookTimeoutSeconds: request.hookTimeoutSeconds }),
          command: agent.command,
        }),
        env: { ...cliEnv, ...env },
        stdin: agent.stdin,
        timeoutMs: limits.taskMs,
      });
      const executionMs = performance.now() - started;

      // `--rm` covers a normal exit. A killed CLI can leave its container running, so remove and verify.
      let teardown: TeardownReport = { status: "clean" };
      if (run.timedOut || run.exitCode === undefined) {
        const cleanup = (args: readonly string[]) =>
          exec({ command: spec.runtime, args, env: cliEnv, timeoutMs: limits.teardownMs, evenIfInterrupted: true });
        const removed = await cleanup(["rm", "-f", containerName]);
        if (removed.exitCode !== 0 && (await cleanup(["container", "inspect", containerName])).exitCode === 0) {
          teardown = {
            status: "failed",
            error: `container ${containerName} is still present: ${removed.lines.join(" ")}`,
            fallbackCleanup: "failed",
          };
        }
      }

      for (const line of run.lines) request.onLine?.(line);
      if (run.exitCode === CONTAINER_START_FAILED || (run.exitCode === undefined && !run.timedOut)) {
        const detail = run.error ?? (run.lines.slice(-3).join(" ") || "no output");
        return { ...notStarted(`The ${spec.runtime} container could not run: ${detail}`, executionMs), teardown };
      }

      const diagnostics = [
        ...(run.timedOut ? [`The agent ran past its ${String(Math.round(limits.taskMs / 1_000))}s limit.`] : []),
        ...(teardown.status === "failed" ? [`Teardown failed: ${teardown.error}`] : []),
      ];
      return {
        outcome: run.timedOut ? "timed-out" : "succeeded",
        lines: run.lines,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        sandboxFailed: teardown.status === "failed",
        timings: { setupMs: 0, executionMs },
        teardown,
        diagnostics,
        ...(diagnostics.length === 0 ? {} : { error: diagnostics.join(" ") }),
      };
    },
  };
};
