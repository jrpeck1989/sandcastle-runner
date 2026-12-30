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
import { availableParallelism } from "node:os";
import { posix } from "node:path";
import { AGENT_WORKSPACE_DIR, buildAgentContainerArgs, CONTAINER_START_FAILED } from "../core/agent-container.ts";
import type { TeardownReport } from "../core/bounded-sandbox.ts";
import { containerCliEnvironment } from "../core/check-container.ts";
import { clampContainerResources, type ContainerRuntime } from "../core/config-schema.ts";
import { checkContainerEnv, checkSecretFreeEnv } from "../core/credential-guard.ts";
import { credentialModeFromEnv, getDefaultRegistry } from "../core/harness-registry.ts";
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
  /** Host CPU count used to clamp container `--cpus`. Defaults to `os.availableParallelism()`. */
  readonly availableCpus?: number;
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

const commandFor = ({ agent, prompt, spec }: SandboxExecRequest): AgentCommand => {
  if (agent.kind === "command") {
    return { ok: true, command: agent.command, stdin: agent.stdin ?? prompt, env: agent.env };
  }
  const policy = spec.credentialPolicy;
  const mergedInputEnv = { ...spec.env, ...agent.env };
  const credentialMode =
    (policy.kind === "harness" ? policy.credentialMode : undefined) ??
    credentialModeFromEnv(getDefaultRegistry(), agent.harness, mergedInputEnv);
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

export const DEFAULT_IMAGE_INSPECT_MS = 20_000;
export const DEFAULT_IMAGE_PULL_MS = 5 * 60_000;

export interface EnsureContainerImageOptions {
  readonly runtime: ContainerRuntime;
  readonly image: string;
  readonly exec?: ContainerExecFn;
  /** Source of the allow-listed variables the container CLI itself needs (zero provider or GitHub secrets). */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly inspectTimeoutMs?: number;
  readonly pullTimeoutMs?: number;
  readonly onLine?: (line: string) => void;
}

export type EnsureContainerImageResult =
  | {
      readonly ok: true;
      readonly status: "present" | "pulled";
      readonly durationMs: number;
      readonly lines: readonly string[];
    }
  | {
      readonly ok: false;
      readonly timedOut: boolean;
      readonly reason: string;
      readonly durationMs: number;
      readonly lines: readonly string[];
    };

/**
 * Ensures `image` is present in the local container daemon before preflight probes run.
 *
 * Inspects locally first so offline and locally prebuilt images work with zero network
 * calls; only pulls (under the `setupMs` budget, default 5 minutes) when the image is
 * missing locally.
 */
export const ensureContainerImage = async (
  options: EnsureContainerImageOptions,
): Promise<EnsureContainerImageResult> => {
  const exec = options.exec ?? execContainerCli;
  const cliEnv = containerCliEnvironment(options.hostEnv);
  const inspectTimeoutMs = options.inspectTimeoutMs ?? DEFAULT_IMAGE_INSPECT_MS;
  const pullTimeoutMs = options.pullTimeoutMs ?? DEFAULT_IMAGE_PULL_MS;
  const started = performance.now();

  const inspected = await exec({
    command: options.runtime,
    args: ["image", "inspect", options.image],
    env: cliEnv,
    timeoutMs: inspectTimeoutMs,
  });
  if (inspected.exitCode === 0) {
    return {
      ok: true,
      status: "present",
      durationMs: performance.now() - started,
      lines: [],
    };
  }

  const delivered = { count: 0 };
  const onLine = options.onLine;
  const pulled = await exec({
    command: options.runtime,
    args: ["pull", options.image],
    env: cliEnv,
    timeoutMs: pullTimeoutMs,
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
    for (const line of pulled.lines) onLine(line);
  }
  const durationMs = performance.now() - started;

  if (pulled.timedOut) {
    return {
      ok: false,
      timedOut: true,
      reason: `Timed out after ${String(Math.round(pullTimeoutMs / 1_000))}s pulling container image "${options.image}" with ${options.runtime}.`,
      durationMs,
      lines: pulled.lines,
    };
  }
  if (pulled.exitCode !== 0) {
    const detail = pulled.error ?? (pulled.lines.slice(-3).join(" ") || `exit code ${String(pulled.exitCode ?? "unknown")}`);
    return {
      ok: false,
      timedOut: false,
      reason: `Failed to pull container image "${options.image}" with ${options.runtime}: ${detail}`,
      durationMs,
      lines: pulled.lines,
    };
  }
  return {
    ok: true,
    status: "pulled",
    durationMs,
    lines: pulled.lines,
  };
};

/** True for the workspace itself or any parent of it, however the path is spelled. Mounts inside it are fine. */
const coversWorkspace = (target: string): boolean =>
  `${AGENT_WORKSPACE_DIR}/`.startsWith(`${posix.normalize(target).replace(/\/+$/, "")}/`);

export const createContainerSandboxRunner = (options: ContainerSandboxRunnerOptions): SandboxRunner => {
  const exec = options.exec ?? execContainerCli;

  return {
    runtime: options.runtime,
    run: async (request) => {
      const { spec, limits } = request;
      const problems = isolationProblems(request);
      if (spec.mounts.some(({ target }) => coversWorkspace(target))) {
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
      const delivered = { count: 0 };
      const onLine = request.onLine;
      const clampedSpec = {
        ...spec,
        resources: clampContainerResources(spec.resources, options.availableCpus ?? availableParallelism()),
      };
      const run = await exec({
        command: clampedSpec.runtime,
        args: buildAgentContainerArgs({
          spec: clampedSpec,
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
        ...(onLine === undefined
          ? {}
          : {
              onLine: (line) => {
                delivered.count += 1;
                onLine(line);
              },
            }),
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

      if (delivered.count === 0 && onLine !== undefined) {
        for (const line of run.lines) onLine(line);
      }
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
