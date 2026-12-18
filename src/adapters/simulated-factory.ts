/**
 * End-to-end simulated delivery factory adapter: wires real temporary git
 * repositories (`createTempProject`), `gitWorkspace`, in-memory tracker doubles
 * (`createSimulatedTracker`), atomic file checkpoints, non-force recovery branch
 * saving (`GitHost`), and scripted harnesses (`simulatedImplementerCommand`)
 * into `runTicket` with zero secrets and zero model spend.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRunnerConfig, type ResolvedRunnerConfig } from "../core/config-schema.ts";
import { runTicket, type RunTicketResult } from "../core/delivery-engine.ts";
import { systemClock, type GitHost, type Notifier } from "../core/engine-ports.ts";
import type { AgentRunRequest, AgentRunResult } from "../core/git-workspace-port.ts";
import type { ExecutionLimits } from "../core/harness-registry.ts";
import {
  playImplementScenario,
  SIMULATED_REPO,
  simulatedQueue,
  type ImplementScenario,
  type ScenarioRun,
} from "../core/implement-scenarios.ts";
import type { BaseRef } from "../core/issue-branch.ts";
import type { QueuePolicy, TicketComment, TrackedTicket } from "../core/issue-tracker.ts";
import { ledgerRoles, withRunLedger, type RunLedgerHook } from "../core/run-ledger.ts";
import type { PinnedSkills } from "../core/pinned-skills.ts";
import { dummyCredentialFor } from "../core/preflight-scenarios.ts";
import type { NativeStack, PullRequestRecord } from "../core/pull-evidence.ts";
import type { SimulationBehaviour } from "../core/simulated-clients.ts";
import {
  simulatedImplementerCommand,
  type ImplementerBehaviour,
} from "../core/simulated-implementer.ts";
import {
  simulatedFixerCommand,
  simulatedPrWriterCommand,
  simulatedReviewerCommand,
  type FixerBehaviour,
  type PrWriterBehaviour,
  type ReviewerBehaviour,
} from "../core/simulated-reviewer.ts";
import { createSimulatedGitHost, type SimulatedGitHost } from "../core/simulated-git-host.ts";
import { createSimulatedTracker, type SimulatedTracker } from "../core/simulated-tracker.ts";
import { createFileCheckpointStore, type FileCheckpointStore } from "./checkpoint-store.ts";
import { gitTry } from "./git.ts";
import { gitWorkspace } from "./git-workspace.ts";
import { createSimulatedProcessProbe } from "./preflight-probes.ts";
import { runProcess } from "./process-run.ts";
import { loadBundledSkills } from "./skills-loader.ts";
import { createTempProject, type TempProject } from "./temp-project.ts";
import { assignmentFor, createUsageRecorder } from "./usage-recorder.ts";

export interface SimulatedFactoryOptions {
  readonly repo?: string;
  readonly tickets?: readonly TrackedTicket[];
  readonly pulls?: readonly PullRequestRecord[];
  readonly stacks?: readonly NativeStack[];
  readonly comments?: Readonly<Record<string, readonly TicketComment[]>>;
  readonly config?: ResolvedRunnerConfig;
  readonly policy?: QueuePolicy;
  readonly notifier?: Notifier;
  readonly ledger?: RunLedgerHook;
  /** When true, wires separated in-memory Publish and Report boundaries backed by the real temp git remote. */
  readonly enablePublishReport?: boolean;
}

export interface SimulatedRunOptions {
  readonly ticketId: string;
  readonly behaviour?: ImplementerBehaviour;
  readonly reviewerBehaviour?: ReviewerBehaviour;
  readonly fixerBehaviour?: FixerBehaviour;
  readonly prWriterBehaviour?: PrWriterBehaviour;
  readonly stopAfterVerify?: boolean;
  readonly stopAfterReview?: boolean;
  readonly config?: ResolvedRunnerConfig;
  readonly unverifiedImplementModel?: boolean;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly probeBehaviours?: Readonly<Partial<Record<string, SimulationBehaviour>>>;
  readonly agentLimits?: ExecutionLimits;
  readonly reviewLimits?: ExecutionLimits;
  readonly fixLimits?: ExecutionLimits;
  readonly prWriterLimits?: ExecutionLimits;
  readonly baseOverride?: BaseRef;
  readonly crashDuringVerify?: boolean;
  readonly runId?: string;
  readonly runUrl?: string;
}

export interface SimulatedFactory {
  readonly project: TempProject;
  readonly tracker: SimulatedTracker;
  readonly checkpoints: FileCheckpointStore;
  readonly config: ResolvedRunnerConfig;
  readonly skills: PinnedSkills;
  readonly simulatedGitHost?: SimulatedGitHost;
  readonly agentRuns: { readonly request: AgentRunRequest; readonly run: AgentRunResult }[];
  readonly probes: { count: number };
  readonly run: (options: SimulatedRunOptions) => Promise<RunTicketResult>;
  readonly cleanup: () => void;
}

const defaultSimConfig = (): ResolvedRunnerConfig => {
  const parsed = parseRunnerConfig({ schemaVersion: 1 });
  if (!parsed.ok) {
    throw new Error(`Invalid default config: ${parsed.issues.map((i) => i.message).join("; ")}`);
  }
  return parsed.config;
};

/** Builds dummy host credentials for every active role in `config`. Never holds real secrets. */
export const dummyHostEnvForConfig = (config: ResolvedRunnerConfig): Record<string, string> => {
  const assignments = [
    config.roles.implement,
    config.roles.review,
    config.roles.fix,
    ...(config.roles["pr-writer"] !== undefined ? [config.roles["pr-writer"]] : []),
  ];
  const env: Record<string, string> = {};
  for (const assignment of assignments) {
    const slot = config.registry.harnesses[assignment.harness].credentials[assignment.credentialMode];
    if (slot !== undefined) {
      env[slot.hostEnvVar] = dummyCredentialFor(assignment.harness);
    }
  }
  return env;
};

/** Creates a local GitHost that saves non-force recovery branches to `origin` without ever touching the default branch. */
const createLocalRecoveryGitHost = (project: TempProject): GitHost => ({
  saveRecoveryBranch: async ({ recoveryBranch, commitSha, defaultBranch }) => {
    if (recoveryBranch === defaultBranch || recoveryBranch === `refs/heads/${defaultBranch}`) {
      return { ok: false, detail: `refused to write recovery branch onto default branch "${defaultBranch}"` };
    }
    const targetRef = recoveryBranch.startsWith("refs/heads/") ? recoveryBranch : `refs/heads/${recoveryBranch}`;
    // Non-force push with empty old-ref expectation: never overwrites an existing branch.
    const existing = await gitTry(["ls-remote", "origin", targetRef], { cwd: project.repoDir, env: project.gitEnv });
    if (existing.code === 0 && existing.stdout.trim() !== "") {
      return { ok: false, detail: `recovery ref "${targetRef}" already exists` };
    }
    const pushed = await gitTry(["push", "origin", `${commitSha}:${targetRef}`], {
      cwd: project.repoDir,
      env: project.gitEnv,
    });
    if (pushed.code !== 0) {
      return { ok: false, detail: pushed.stderr.trim() || `git push exited with ${String(pushed.code)}` };
    }
    return { ok: true, recoveryRef: targetRef };
  },
});

export const createSimulatedFactory = async (options: SimulatedFactoryOptions = {}): Promise<SimulatedFactory> => {
  const config = options.config ?? defaultSimConfig();
  const skills = loadBundledSkills();
  const project = await createTempProject();
  const repo = options.repo ?? SIMULATED_REPO;
  const tracker = createSimulatedTracker({
    scope: repo,
    tickets: options.tickets ?? simulatedQueue(),
    ...(options.policy === undefined ? {} : { policy: options.policy }),
    ...(options.pulls === undefined ? {} : { pulls: options.pulls }),
    ...(options.stacks === undefined ? {} : { stacks: options.stacks }),
    ...(options.comments === undefined ? {} : { comments: options.comments }),
    defaultBranch: async () => ({ name: "main", sha: await project.remoteTip("main") }),
  });
  const checkpoints = createFileCheckpointStore(join(project.root, "checkpoints"));
  const simulatedGitHost =
    options.enablePublishReport === true
      ? createSimulatedGitHost({
          repo,
          appSlug: "sandcastle-review-app",
          ciChecks: [{ name: "ci/check", conclusion: "success" }],
        })
      : undefined;

  const gitHost: GitHost = {
    ...createLocalRecoveryGitHost(project),
    ...(simulatedGitHost === undefined
      ? {}
      : {
          publisher: {
            findOpenPullRequests: (headBranch) => simulatedGitHost.publisher.findOpenPullRequests(headBranch),
            createPullRequest: async (input) => {
              if (await project.remoteHas(input.baseBranch)) {
                simulatedGitHost.setBranchTip(input.baseBranch, await project.remoteTip(input.baseBranch));
              }
              if (await project.remoteHas(input.headBranch)) {
                simulatedGitHost.setBranchTip(input.headBranch, await project.remoteTip(input.headBranch));
              }
              return simulatedGitHost.publisher.createPullRequest(input);
            },
            updatePullRequest: (prNumber, input) => simulatedGitHost.publisher.updatePullRequest(prNumber, input),
            verifyRemoteBranch: async (branchName) =>
              (await project.remoteHas(branchName))
                ? { branch: branchName, sha: await project.remoteTip(branchName) }
                : null,
          },
          checkReporter: simulatedGitHost.checkReporter,
        }),
  };
  const agentRuns: { readonly request: AgentRunRequest; readonly run: AgentRunResult }[] = [];
  const probes = { count: 0 };
  let runCounter = 0;

  const run = async (runOptions: SimulatedRunOptions): Promise<RunTicketResult> => {
    runCounter += 1;
    const baseConfig = runOptions.config ?? config;
    const effectiveConfig: ResolvedRunnerConfig =
      runOptions.unverifiedImplementModel === true
        ? {
            ...baseConfig,
            roles: {
              ...baseConfig.roles,
              implement: { ...baseConfig.roles.implement, verified: false },
            },
          }
        : baseConfig;

    const hostEnv = runOptions.hostEnv ?? dummyHostEnvForConfig(effectiveConfig);
    const repoInstructionsPath = join(project.repoDir, "AGENTS.md");
    const repoInstructions = existsSync(repoInstructionsPath) ? readFileSync(repoInstructionsPath, "utf8") : undefined;

    let reviewCallIndex = 0;
    let fixCycleIndex = 0;

    const usage = createUsageRecorder(effectiveConfig);
    const runId = runOptions.runId ?? `sim-run-${String(runCounter)}`;

    const baseWorkspace = gitWorkspace({
      repoDir: project.repoDir,
      worktreeRoot: project.worktreeRoot,
      checkCommand: project.checkCommand,
      checkLimitMs: 15_000,
      gitEnv: project.gitEnv,
      runAgent: usage.aroundAgent(async (cwd, request) => {
        const assignment = assignmentFor(effectiveConfig, request);
        const ticketObj = tracker.ticket(runOptions.ticketId);
        const title = ticketObj?.title ?? "";

        let spec;
        if (request.mode === "pr-writer") {
          spec = simulatedPrWriterCommand({
            harness: assignment.harness,
            modelId: assignment.modelId,
            behaviour: runOptions.prWriterBehaviour ?? "valid-json",
            displayId: ticketObj?.displayId ?? `#${runOptions.ticketId}`,
            title,
            structuredOutputMode:
              request.structuredOutputMode ?? effectiveConfig.registry.harnesses[assignment.harness].structuredOutput,
            env: request.env ?? {},
          });
        } else if (request.mode === "review") {
          const idx = reviewCallIndex;
          reviewCallIndex += 1;
          spec = simulatedReviewerCommand({
            harness: assignment.harness,
            modelId: assignment.modelId,
            behaviour: runOptions.reviewerBehaviour ?? "approve-first",
            callIndex: idx,
            title,
            structuredOutputMode:
              request.structuredOutputMode ?? effectiveConfig.registry.harnesses[assignment.harness].structuredOutput,
            env: request.env ?? {},
          });
        } else if (request.mode === "fix") {
          fixCycleIndex += 1;
          spec = simulatedFixerCommand({
            harness: assignment.harness,
            modelId: assignment.modelId,
            behaviour: runOptions.fixerBehaviour ?? "fix-clean",
            cycle: fixCycleIndex,
            title,
            skillsCommit: skills.commit,
            env: request.env ?? {},
          });
        } else {
          spec = simulatedImplementerCommand({
            harness: assignment.harness,
            modelId: assignment.modelId,
            behaviour: runOptions.behaviour ?? "complete",
            title,
            skillsCommit: skills.commit,
            env: request.env ?? {},
          });
        }

        const result = await runProcess({
          cwd,
          command: spec.command,
          stdin: request.prompt,
          env: { ...spec.env, ...project.gitEnv },
          timeoutMs: (runOptions.agentLimits ?? request.limits ?? assignment.limits).timeoutMs,
        });
        agentRuns.push({ request, run: result });
        return result;
      }),
    });

    const workspace =
      runOptions.crashDuringVerify === true
        ? {
            ...baseWorkspace,
            open: async (plan: Parameters<typeof baseWorkspace.open>[0]) => {
              const session = await baseWorkspace.open(plan);
              return {
                ...session,
                runCheck: () => Promise.reject(new Error("simulated runner crash during verification")),
              };
            },
          }
        : baseWorkspace;

    const processProbe = createSimulatedProcessProbe({
      repoDir: project.repoDir,
      ...(runOptions.probeBehaviours === undefined ? {} : { behaviours: runOptions.probeBehaviours }),
    });

    const deliver = () => runTicket({
      repositoryId: repo,
      ticketId: runOptions.ticketId,
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace,
      gitHost,
      checkpoints,
      ...(options.notifier === undefined ? {} : { notifier: options.notifier }),
      runId,
      config: effectiveConfig,
      ...(options.policy === undefined ? {} : { queuePolicy: options.policy }),
      ...(runOptions.baseOverride === undefined ? {} : { baseOverride: runOptions.baseOverride }),
      preflight: {
        kind: "run",
        hostEnv,
        probe: usage.aroundProbe((request) => {
          probes.count += 1;
          return processProbe(request);
        }),
        probeLimits: { timeoutMs: 10_000, maxTurns: 1, maxBudgetUsd: 0.05 },
      },
      prompt: {
        skills,
        checkCommand: project.checkCommand,
        ...(repoInstructions === undefined ? {} : { repoInstructions }),
      },
      ...(runOptions.agentLimits === undefined ? {} : { agentLimits: runOptions.agentLimits }),
      ...(runOptions.reviewLimits === undefined ? {} : { reviewLimits: runOptions.reviewLimits }),
      ...(runOptions.fixLimits === undefined ? {} : { fixLimits: runOptions.fixLimits }),
      ...(runOptions.prWriterLimits === undefined ? {} : { prWriterLimits: runOptions.prWriterLimits }),
      ...(runOptions.stopAfterVerify === undefined ? {} : { stopAfterVerify: runOptions.stopAfterVerify }),
      ...(runOptions.stopAfterReview === undefined ? {} : { stopAfterReview: runOptions.stopAfterReview }),
      ...(runOptions.runUrl === undefined ? {} : { runUrl: runOptions.runUrl }),
    });

    return withRunLedger(
      {
        ledger: options.ledger,
        start: {
          runId,
          repositoryId: repo,
          ticketId: runOptions.ticketId,
          mode: "simulated",
          roles: ledgerRoles(effectiveConfig),
        },
        clock: systemClock(),
        secrets: Object.values(hostEnv).filter((value) => value !== undefined),
        usage: usage.records,
      },
      deliver,
    );
  };

  return {
    project,
    tracker,
    checkpoints,
    config,
    skills,
    ...(simulatedGitHost === undefined ? {} : { simulatedGitHost }),
    agentRuns,
    probes,
    run,
    cleanup: project.cleanup,
  };
};

export interface RunImplementScenarioOptions {
  readonly scenario: ImplementScenario;
  readonly keep?: boolean;
  readonly config?: ResolvedRunnerConfig;
  readonly log?: (line: string) => void;
}

export interface KeptScenarioRun extends ScenarioRun {
  readonly keptAt: string | null;
}

/** Plays one built-in delivery scenario end-to-end on a fresh temporary git repository. */
export const runImplementScenario = async ({
  scenario,
  keep = false,
  config,
  log,
}: RunImplementScenarioOptions): Promise<KeptScenarioRun> => {
  const factory = await createSimulatedFactory({
    repo: SIMULATED_REPO,
    tickets: simulatedQueue(),
    ...(config === undefined ? {} : { config }),
  });
  const { tracker, project } = factory;

  try {
    const played = await playImplementScenario(
      scenario,
      {
        run: (stepOptions) => factory.run(stepOptions),
        moveBase: () =>
          project.pushAsPerson("main", "README.md", "# Greeting tools\n\nUpdated on main while ticket was blocked.\n"),
        removeLabel: (ticketId, label) => {
          tracker.update(ticketId, (current) => ({
            ...current,
            labels: current.labels.filter((existing) => existing !== label),
          }));
        },
        labels: tracker.labels,
        handovers: (ticketId) => tracker.posted(ticketId).length,
        baseTip: () => project.remoteTip("main"),
        remoteBranch: async (branch, since) =>
          (await project.remoteHas(branch))
            ? {
                tip: await project.remoteTip(branch),
                subjects: (await project.remoteLog(branch, since)).map((commit) => commit.subject),
              }
            : null,
        lastAgentOutput: () => factory.agentRuns.at(-1)?.run.lines ?? null,
        agentRunCount: () =>
          factory.agentRuns.filter((entry) => (entry.request.mode ?? "implement") === "implement").length,
      },
      log,
    );
    return { ...played, keptAt: keep ? project.root : null };
  } finally {
    if (!keep) factory.cleanup();
  }
};
