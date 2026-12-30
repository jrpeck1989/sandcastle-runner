/**
 * The local run profile: the same delivery engine as CI, driven from a
 * developer's own clone with Docker or Podman and local credentials.
 *
 * - Everything that can be checked for free is checked before a model is called.
 * - Git uses the developer's own login. Containers get only their role's model
 *   credential. A personal GitHub token stays in this process.
 * - A personal token can open the pull request but never writes the independent
 *   review check, so a local run cannot unblock a dependent ticket by itself.
 * - State lives outside the repository, so a crashed or interrupted run resumes.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { egressIsUnenforced } from "../core/agent-container.ts";
import { errorMessage } from "../core/bounded-sandbox.ts";
import { containerCliEnvironment } from "../core/check-container.ts";
import type { CheckpointStore } from "../core/checkpoint.ts";
import { brandLiveWriter } from "../core/claim-gate.ts";
import type { ContainerMount, ContainerRuntime, ResolvedRunnerConfig, RoleContainerOverride } from "../core/config-schema.ts";
import { runTicket, type RunTicketResult } from "../core/delivery-engine.ts";
import { systemClock, type Notifier } from "../core/engine-ports.ts";
import { checkSandboxEnvFile } from "../core/env-guard.ts";
import type { AgentRunRequest, AgentRunResult } from "../core/git-workspace-port.ts";
import type { Role } from "../core/harness-registry.ts";
import type { BaseRef } from "../core/issue-branch.ts";
import {
  ACTIVE_TICKET_STAGES,
  queuePolicyFromConfig,
  stageLabelFor,
  stageLabelsOf,
  type IssueTracker,
  type QueuePolicy,
} from "../core/issue-tracker.ts";
import { liveHostEnvForHarnesses } from "../core/live-preflight.ts";
import { createLiveProofAuthority } from "../core/live-proof.ts";
import { describeProgress, expandMountSource, gitHubSlugFromRemoteUrl } from "../core/local-profile.ts";
import { loaded, missing, type Evidence } from "../core/pull-evidence.ts";
import { parseRepositorySlug } from "../core/queue-preview.ts";
import { sanitise, secretValuesFrom } from "../core/redaction.ts";
import { ledgerRoles, withRunLedger } from "../core/run-ledger.ts";
import { buildSandboxSpec, DEFAULT_SANDBOX_IMAGE, resolveEgressPolicy } from "../core/sandbox-policy.ts";
import type { SandboxRunner } from "../core/sandbox-runner.ts";
import { summariseUsage, type RunUsageSummary } from "../core/usage-summary.ts";
import { createContainerSandboxRunner, hostContainerUser } from "./agent-container.ts";
import { createContainerCheckRunner, createContainerCliExec, type ContainerExecFn } from "./check-container.ts";
import { createFileCheckpointStore } from "./checkpoint-store.ts";
import { disableRepoAutoMaintenance, git, GIT_NO_AUTO_MAINTENANCE_FLAGS, gitTry } from "./git.ts";
import { createGitHubPullRequestPublisher } from "./github-host.ts";
import { createGitHubHttpClient } from "./github-http.ts";
import { gitWorkspace } from "./git-workspace.ts";
import { BUILTIN_HARNESS_ADAPTERS } from "./harness-adapters.ts";
import { ledgerHookFromConfig } from "./ledger-command.ts";
import type { DefaultBranchRef } from "./linear-tracker.ts";
import { createNotifierFromConfig } from "./notifiers.ts";
import { createLiveSandboxProbe } from "./preflight-probes.ts";
import { createRecoveryGitHost } from "./recovery-git-host.ts";
import { loadBundledSkills } from "./skills-loader.ts";
import { createTrackerFromConfig } from "./tracker-factory.ts";
import { assignmentFor, createUsageRecorder } from "./usage-recorder.ts";

type HostEnv = Readonly<Record<string, string | undefined>>;

const SETUP_MS = 5 * 60_000;
const TEARDOWN_MS = 60_000;
const RUNTIME_QUERY_MS = 20_000;
/** The developer's hooks must not run for the runner's own git commands. */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"] as const;

export interface LocalProfileOptions {
  readonly cwd: string;
  readonly env: HostEnv;
  readonly config: ResolvedRunnerConfig;
  readonly ticketId: string;
  /** `owner/name`. Defaults to `GITHUB_REPOSITORY`, then to a github.com `origin`. */
  readonly repo?: string;
  readonly runtime?: ContainerRuntime;
  readonly stateDir?: string;
  readonly baseOverride?: BaseRef;
  readonly stopAfterVerify?: boolean;
  readonly stopAfterReview?: boolean;
  readonly fetchFn?: typeof fetch;
  /** Aborting it stops the running container and hands the ticket back as blocked. */
  readonly interrupt?: AbortSignal;
  /** Progress and warnings, already redacted. */
  readonly onProgress?: (line: string) => void;
}

export type LocalProfileOutcome =
  | { readonly started: false; readonly problems: readonly string[] }
  | { readonly started: true; readonly result: RunTicketResult; readonly usage: RunUsageSummary };

const activeAssignments = ({ roles }: ResolvedRunnerConfig) => [
  roles.implement,
  roles.review,
  roles.fix,
  ...(roles["pr-writer"] === undefined ? [] : [roles["pr-writer"]]),
];

/** Resolves every configured mount to a real absolute path, so a symlink cannot hide what is shared. */
const resolveMounts = (
  config: ResolvedRunnerConfig,
  host: { readonly home: string | undefined; readonly repoDir: string },
  problems: string[],
): ResolvedRunnerConfig => {
  const resolveAll = (mounts: readonly ContainerMount[]): ContainerMount[] =>
    mounts.map((mount) => {
      const source = expandMountSource(mount.source, host);
      if (!existsSync(source)) {
        problems.push(`Mount source "${mount.source}" does not exist (${source}).`);
        return mount;
      }
      const real = realpathSync(source);
      if (real.includes(":")) problems.push(`Mount source "${real}" contains ":", which container runtimes cannot mount.`);
      return { ...mount, source: real };
    });
  const roleContainers: Partial<Record<Role, RoleContainerOverride>> = {};
  for (const [role, override] of Object.entries(config.roleContainers) as [Role, RoleContainerOverride][]) {
    roleContainers[role] = { ...override, ...(override.mounts === undefined ? {} : { mounts: resolveAll(override.mounts) }) };
  }
  return { ...config, container: { ...config.container, mounts: resolveAll(config.container.mounts) }, roleContainers };
};

const runtimeProblems = async (runtime: ContainerRuntime, image: string, exec: ContainerExecFn, env: HostEnv): Promise<string[]> => {
  const query = (args: readonly string[]) =>
    exec({ command: runtime, args, env: containerCliEnvironment(env), timeoutMs: RUNTIME_QUERY_MS });
  const info = await query(["info"]);
  if (info.exitCode !== 0) return [`${runtime} is not available: ${info.error ?? (info.lines.slice(-1).join("") || "`info` failed")}.`];
  // Never pull by itself: the image runs with a model credential, so fetching one is the developer's decision.
  return (await query(["image", "inspect", image])).exitCode === 0
    ? []
    : [`Image "${image}" is not on this machine. Build or pull it with ${runtime}, or set container.image in the config.`];
};

/** Stops two local runs of one ticket from sharing a working directory. A lock left by a dead process is taken over. */
const acquireLock = (file: string): { readonly release: () => void } | { readonly heldBy: number } => {
  const attempt = (): boolean => {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  if (!attempt()) {
    const pid = Number(readFileSync(file, "utf8"));
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) return { heldBy: pid };
    rmSync(file, { force: true });
    if (!attempt()) return { heldBy: Number(readFileSync(file, "utf8")) };
  }
  return {
    release: () => {
      rmSync(file, { force: true });
    },
  };
};

const defaultBranchReader = (repoDir: string) => async (): Promise<Evidence<DefaultBranchRef>> => {
  const listed = await gitTry(["ls-remote", "--symref", "origin", "HEAD"], { cwd: repoDir });
  if (listed.code !== 0) return missing(`could not read origin: ${listed.stderr.trim()}`);
  const name = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(listed.stdout)?.[1];
  const sha = /^([0-9a-f]{40})\tHEAD$/m.exec(listed.stdout)?.[1];
  return name === undefined || sha === undefined ? missing("origin does not report a default branch") : loaded({ name, sha });
};

/**
 * Gives a ticket back to the queue when a local run died while it held the claim.
 * The caller holds this ticket's lock, and only a local run writes this checkpoint,
 * so a claim without such a checkpoint belongs to someone else and is left alone.
 */
const releaseAbandonedClaim = async (
  tracker: IssueTracker,
  checkpoints: CheckpointStore,
  { repositoryId, ticketId, policy }: { readonly repositoryId: string; readonly ticketId: string; readonly policy: QueuePolicy },
): Promise<boolean> => {
  const checkpoint = await checkpoints.load(repositoryId, ticketId);
  if (checkpoint === null || ["published", "reported", "blocked"].includes(checkpoint.stage)) return false;
  const { tickets } = await tracker.readQueueSnapshot({ explicitTicketId: ticketId, policy });
  const labels = tickets.find(({ id }) => id === ticketId)?.labels ?? [];
  const stages = labels.filter((label) => stageLabelsOf(policy.labels).includes(label));
  const active = ACTIVE_TICKET_STAGES.map((stage) => stageLabelFor(stage, policy.labels));
  if (stages.length !== 1 || !active.includes(stages[0] ?? "")) return false;
  await tracker.setStage(ticketId, null);
  return true;
};

const withTrailingSlash = (path: string): string => `${path.replace(/\/+$/, "")}/`;

/**
 * Adds a run's own mounts to the configured ones, always read-only. A configured mount at or below the
 * same target wins, because container runtimes refuse duplicate targets and cannot nest inside a read-only mount.
 */
const withReadOnlyMounts = (
  configured: readonly ContainerMount[],
  requested: AgentRunRequest["readOnlyMounts"] = [],
): readonly ContainerMount[] => [
  ...configured,
  ...requested
    .filter(({ target }) => !configured.some((mount) => withTrailingSlash(mount.target).startsWith(withTrailingSlash(target))))
    .map(({ source, target }) => ({ source, target, readOnly: true })),
];

/** Exported for tests. */
export const agentRunner =
  (
    config: ResolvedRunnerConfig,
    runner: SandboxRunner,
    hooks?: { readonly onLine?: (request: AgentRunRequest, line: string) => void },
  ) =>
  async (cwd: string, request: AgentRunRequest): Promise<AgentRunResult> => {
    const assignment = assignmentFor(config, request);
    const limits = request.limits ?? assignment.limits;
    const env = request.env ?? {};
    const failed = (error: string): AgentRunResult => ({ lines: [], exitCode: undefined, timedOut: false, sandboxFailed: true, error });
    const built = buildSandboxSpec({
      config,
      role: assignment.role,
      env,
      credentialPolicy: { kind: "harness", harness: assignment.harness, credentialMode: assignment.credentialMode },
    });
    if (!built.ok) return failed(built.problems.join(" "));
    const prepared = BUILTIN_HARNESS_ADAPTERS[assignment.harness].prepareCommand({
      harness: assignment.harness,
      mode: request.mode ?? "implement",
      modelId: assignment.modelId,
      prompt: request.prompt,
      credentialMode: assignment.credentialMode,
      env,
      limits,
      registry: config.registry,
      ...(assignment.effort === undefined ? {} : { effort: assignment.effort }),
      ...(request.outputSchema === undefined ? {} : { outputSchema: request.outputSchema }),
    });
    if (!prepared.ok) return failed(prepared.detail);
    const run = await runner.run({
      repoDir: cwd,
      branch: "",
      spec: { ...built.spec, mounts: withReadOnlyMounts(built.spec.mounts, request.readOnlyMounts) },
      agent: {
        kind: "command",
        name: assignment.harness,
        command: prepared.prepared.command,
        // The adapter's env adds harness settings, such as OpenCode's model and permission config.
        env: prepared.prepared.env,
        ...(prepared.prepared.stdin === undefined ? {} : { stdin: prepared.prepared.stdin }),
      },
      prompt: request.prompt,
      limits: { setupMs: SETUP_MS, taskMs: limits.timeoutMs, teardownMs: TEARDOWN_MS },
      ...(hooks?.onLine === undefined ? {} : { onLine: (line) => hooks.onLine?.(request, line) }),
    });
    return {
      lines: run.lines,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      sandboxFailed: run.sandboxFailed,
      ...(run.error === undefined ? {} : { error: run.error }),
    };
  };

/** A tiny repository of its own for the preflight probes, so they never see or touch the developer's checkout. */
const createProbeDir = async (stateDir: string): Promise<string> => {
  const dir = mkdtempSync(join(stateDir, "probe-"));
  await git([...NO_HOOKS, ...GIT_NO_AUTO_MAINTENANCE_FLAGS, "init", "--quiet", dir], { cwd: stateDir });
  await disableRepoAutoMaintenance(dir);
  writeFileSync(join(dir, "AGENTS.md"), "# Preflight\n\nThis directory is only a connection test. Do not change anything.\n");
  return dir;
};

const defaultStateDir = (env: HostEnv, name: string, key: string): string | undefined => {
  const root = env.XDG_STATE_HOME ?? (env.HOME === undefined ? undefined : join(env.HOME, ".local", "state"));
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 10);
  return root === undefined ? undefined : join(root, "sandcastle-runner", `${name.replace(/[^A-Za-z0-9._-]/g, "-")}-${digest}`);
};

export const runLocalProfile = async (options: LocalProfileOptions): Promise<LocalProfileOutcome> => {
  const { env, ticketId } = options;
  const secrets = secretValuesFrom(env);
  const progress = (line: string): void => {
    options.onProgress?.(sanitise(line, secrets, 1_000));
  };
  const refused = (problems: readonly string[]): LocalProfileOutcome => ({
    started: false,
    problems: problems.map((problem) => sanitise(problem, secrets, 1_000)),
  });

  // 1. Everything that can be checked without spending anything.
  const top = await gitTry(["rev-parse", "--show-toplevel"], { cwd: options.cwd });
  if (top.code !== 0) return refused([`${options.cwd} is not inside a git repository.`]);
  const repoDir = top.stdout.trim();
  const origin = await gitTry(["remote", "get-url", "origin"], { cwd: repoDir });
  if (origin.code !== 0) return refused(['This repository has no "origin" remote to push the ticket\'s branch to.']);
  const originUrl = origin.stdout.trim();

  const problems: string[] = [];
  const slug = options.repo ?? env.GITHUB_REPOSITORY ?? gitHubSlugFromRemoteUrl(originUrl);
  if (slug !== undefined) {
    try {
      parseRepositorySlug(slug);
    } catch (error) {
      problems.push(errorMessage(error));
    }
  }
  const checkCommand = options.config.checks.command?.trim() ?? "";
  if (checkCommand === "") problems.push("Missing checks.command in sandcastle-runner configuration.");
  const sandboxEnvPath = join(repoDir, ".sandcastle", ".env");
  if (existsSync(sandboxEnvPath)) problems.push(...checkSandboxEnvFile(readFileSync(sandboxEnvPath, "utf8"), options.config.registry));

  const runtime = options.runtime ?? options.config.container.runtime;
  const image = options.config.container.image ?? DEFAULT_SANDBOX_IMAGE;
  const resolved = resolveMounts(options.config, { home: env.HOME, repoDir }, problems);
  const config: ResolvedRunnerConfig = { ...resolved, container: { ...resolved.container, runtime, image } };
  const exec = createContainerCliExec(options.interrupt);
  problems.push(...(await runtimeProblems(runtime, image, exec, env)));

  const policy = queuePolicyFromConfig(config);
  const readDefaultBranch = defaultBranchReader(repoDir);
  let tracker: IssueTracker | undefined;
  try {
    tracker = createTrackerFromConfig({
      config,
      cwd: repoDir,
      env,
      policy,
      ...(slug === undefined ? {} : { repo: slug }),
      defaultBranch: readDefaultBranch,
      ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
    });
  } catch (error) {
    problems.push(errorMessage(error));
  }
  const defaultBranch = await readDefaultBranch();
  if (defaultBranch.status === "missing") problems.push(defaultBranch.reason);
  const repositoryId = slug ?? `local/${basename(repoDir)}`;
  const stateDir =
    options.stateDir === undefined
      ? defaultStateDir(env, repositoryId, `${originUrl}\n${repoDir}`)
      : resolve(options.cwd, options.stateDir);
  if (stateDir === undefined) problems.push("Cannot choose a state directory: set HOME or pass --state-dir.");
  if (problems.length > 0 || tracker === undefined || defaultBranch.status === "missing" || stateDir === undefined) return refused(problems);

  mkdirSync(join(stateDir, "locks"), { recursive: true, mode: 0o700 });
  const lockFile = join(stateDir, "locks", `${ticketId.replace(/[^A-Za-z0-9._-]/g, "_")}.lock`);
  const lock = acquireLock(lockFile);
  if ("heldBy" in lock) {
    return refused([`Process ${String(lock.heldBy)} is already running ticket ${ticketId}. If it is not, delete ${lockFile}.`]);
  }

  let probeDir: string | undefined;
  try {
    // 2. Wire the engine's ports to this machine.
    probeDir = await createProbeDir(stateDir);
    await git(
      [...NO_HOOKS, ...GIT_NO_AUTO_MAINTENANCE_FLAGS, "fetch", "--quiet", "--no-tags", "--no-auto-maintenance", "origin", defaultBranch.value.name],
      { cwd: repoDir },
    );
    const instructions = await gitTry(["show", `${defaultBranch.value.sha}:AGENTS.md`], { cwd: repoDir });

    const assignments = activeAssignments(config);
    for (const { role, harness } of assignments) {
      const egress = resolveEgressPolicy(config.roleContainers[role]?.egress ?? config.container.egress, harness, config.registry);
      if (egressIsUnenforced({ egress })) {
        progress(`Warning: the "${egress.profile}" network limit for ${role} is not enforced locally. Its container can reach any host.`);
      }
    }
    const token = (env.GITHUB_TOKEN ?? env.GH_TOKEN ?? "").trim();
    const publisher =
      slug === undefined || token === ""
        ? undefined
        : createGitHubPullRequestPublisher({ repo: slug, client: createGitHubHttpClient(token, options.fetchFn) });
    if (publisher === undefined) {
      progress(
        `No pull request will be opened: ${slug === undefined ? "no GitHub repository is known (pass --repo)" : "GITHUB_TOKEN or GH_TOKEN is not set"}. The run stops after the review.`,
      );
    }

    const user = hostContainerUser();
    const runner = createContainerSandboxRunner({ runtime, exec, hostEnv: env, ...(user === undefined ? {} : { user }) });
    const usage = createUsageRecorder(config);
    const runAgent = agentRunner(config, runner);
    const configured = createNotifierFromConfig({
      targets: config.notifier.targets,
      cwd: repoDir,
      env,
      secrets,
      ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
      onFailure: ({ target, error }) => {
        progress(`Warning: the ${target} alert was not delivered: ${error}`);
      },
    });
    for (const warning of configured.warnings) progress(`Warning: ${warning}`);
    const notifier: Notifier = {
      notify: async (event) => {
        const line = describeProgress(event);
        if (line !== undefined) progress(line);
        await configured.notifier.notify(event);
      },
    };
    const authority = createLiveProofAuthority("live-sandbox-adapter");
    const hostEnv = liveHostEnvForHarnesses(env, assignments.map(({ harness }) => harness), config.registry);
    const runId = `local-${randomBytes(6).toString("hex")}`;
    const trackerPort = tracker;
    const checkpoints = createFileCheckpointStore(join(stateDir, "checkpoints"));
    if (await releaseAbandonedClaim(trackerPort, checkpoints, { repositoryId, ticketId, policy })) {
      progress(`An earlier local run stopped while working on ticket ${ticketId}. Taking it up again.`);
    }
    const probe = createLiveSandboxProbe({ repoDir: probeDir, config, runner, branchPrefix: "probe", authority });

    const deliver = () =>
      runTicket({
        mode: "live",
        repositoryId,
        ticketId,
        runId,
        config,
        queuePolicy: policy,
        tracker: trackerPort,
        writer: brandLiveWriter(trackerPort),
        verifyLiveProof: authority.verifyPreflightProof,
        workspace: gitWorkspace({
          repoDir,
          worktreeRoot: join(stateDir, "worktrees"),
          branchPrefix: policy.branchPrefix,
          checkCommand,
          checkLimitMs: config.checks.timeoutMs,
          checkRunner: createContainerCheckRunner({
            runtime,
            image,
            exec,
            hostEnv: env,
            resources: config.container.resources,
            selinuxLabel: runtime === "podman",
            ...(user === undefined ? {} : { user }),
          }),
          runAgent: usage.aroundAgent((cwd, request) => {
            const { harness, modelId } = assignmentFor(config, request);
            progress(`Running ${request.mode ?? "implement"} with ${harness} (${modelId}).`);
            return runAgent(cwd, request);
          }),
          warn: (message) => {
            progress(`Warning: ${message}`);
          },
        }),
        gitHost: createRecoveryGitHost({ repoDir }),
        ...(publisher === undefined ? {} : { publisher }),
        withoutIndependentCheck: true,
        checkpoints,
        notifier,
        secrets,
        preflight: {
          kind: "run",
          hostEnv,
          probe: usage.aroundProbe((request) => {
            progress(`Checking ${request.assignment.role} access with ${request.assignment.harness} (${request.assignment.modelId}).`);
            return probe(request);
          }),
          verifyRoleProof: authority.verifyRoleProof,
          mintPreflightProof: authority.mintPreflightProof,
        },
        prompt: {
          skills: loadBundledSkills(),
          checkCommand,
          ...(instructions.code === 0 ? { repoInstructions: instructions.stdout } : {}),
        },
        ...(options.baseOverride === undefined ? {} : { baseOverride: options.baseOverride }),
        ...(options.stopAfterVerify === undefined ? {} : { stopAfterVerify: options.stopAfterVerify }),
        ...(options.stopAfterReview === undefined ? {} : { stopAfterReview: options.stopAfterReview }),
      });

    // 3. Run, with the optional external ledger around it.
    const result = await withRunLedger(
      {
        ledger: ledgerHookFromConfig(config.bookend, { cwd: repoDir, env }),
        start: { runId, repositoryId, ticketId, mode: "live", roles: ledgerRoles(config) },
        clock: systemClock(),
        secrets,
        usage: usage.records,
        onWarning: (warning) => {
          progress(`Warning: ${warning}`);
        },
      },
      deliver,
    );
    if (result.outcome === "published" && result.pullLinkWarning !== undefined) {
      progress(`Warning: ${result.pullLinkWarning}`);
    }
    if (result.outcome === "approved" || result.outcome === "ready-for-review") {
      // Unlike CI, no later job takes over here. Left claimed, the ticket would hold up the whole queue.
      try {
        await trackerPort.setStage(ticketId, null);
      } catch (error) {
        progress(`Warning: could not give ticket ${ticketId} back to the queue: ${errorMessage(error)}`);
      }
    }
    return { started: true, result, usage: summariseUsage(usage.records()) };
  } finally {
    if (probeDir !== undefined) rmSync(probeDir, { recursive: true, force: true });
    lock.release();
  }
};
