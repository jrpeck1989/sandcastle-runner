/**
 * End-to-end fixture for `runStackAutomation`: a real temporary git remote,
 * the real GitHub adapters talking to the stateful GitHub double, the real
 * workspace and file stores, and scripted agents that make real commits.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { createFileCheckpointStore } from "../../src/adapters/checkpoint-store.ts";
import { createGitRestacker } from "../../src/adapters/git-restack.ts";
import { gitWorkspace } from "../../src/adapters/git-workspace.ts";
import { git } from "../../src/adapters/git.ts";
import { createGitHubPullRequestPublisher, createGitHubReviewCheckReporter } from "../../src/adapters/github-host.ts";
import { createGitHubIssueTracker } from "../../src/adapters/github-issues-tracker.ts";
import {
  createGitHubChangeRequestReader,
  createGitHubPullBaseEditor,
  createGitHubStackRegistrar,
} from "../../src/adapters/github-stacks.ts";
import { createFileRepairStateStore } from "../../src/adapters/repair-state-store.ts";
import { dummyHostEnvForConfig } from "../../src/adapters/simulated-factory.ts";
import { loadBundledSkills } from "../../src/adapters/skills-loader.ts";
import { createTempProject, type TempProject } from "../../src/adapters/temp-project.ts";
import { brandSimulatedWriter } from "../../src/core/claim-gate.ts";
import { parseRunnerConfig } from "../../src/core/config-schema.ts";
import type { AgentRunRequest, AgentRunResult } from "../../src/core/git-workspace-port.ts";
import { COMPLETE_SIGNAL } from "../../src/core/implement-outcome.ts";
import { queuePolicyFromConfig } from "../../src/core/issue-tracker.ts";
import { PROBE_ANSWER } from "../../src/core/probe-prompt.ts";
import { simulatedOutput, SIMULATION_REPORT } from "../../src/core/simulated-clients.ts";
import { runStackAutomation, type StackAutomationDeps, type StackAutomationResult } from "../../src/core/stack-automation.ts";
import { createFakeGitHub, TEST_REPO, type FakeGitHub, type FixtureIssue } from "./fake-github.ts";

export type Create = (...args: Parameters<typeof createStackProject>) => Promise<StackProject>;

/** A test that gets its own `create`, so tests can run concurrently, and always cleans up after itself. */
export const stackTest = test.extend<{ readonly create: Create }>({
  // eslint-disable-next-line no-empty-pattern -- Vitest reads a fixture's dependencies from this pattern.
  create: async ({}, use) => {
    const made: StackProject[] = [];
    await use(async (...args) => {
      const project = await createStackProject(...args);
      made.push(project);
      return project;
    });
    for (const project of made) project.cleanup();
  },
});

const REVIEW_APP = "sandcastle-review-app";
const skills = loadBundledSkills();

export interface AgentCall {
  readonly mode: string;
  readonly issue: number;
  readonly prompt: string;
}

export interface StackProject {
  readonly project: TempProject;
  readonly github: FakeGitHub;
  /** Every agent run, in order, such as `implement 1` or `review 1`. */
  readonly calls: readonly AgentCall[];
  /** The same runs as short labels, cleared on every read. */
  readonly takeCalls: () => readonly string[];
  /** Queues reviewer decisions for an issue. Without one, the reviewer approves. */
  readonly reviewer: (issue: number, ...decisions: readonly ("approve" | "reject")[]) => void;
  /** Makes the next run of this kind fail as a broken sandbox would. */
  readonly breakSandboxOnce: (mode: string) => void;
  readonly run: () => Promise<Extract<StackAutomationResult, { status: "finished" }>>;
  readonly runRaw: () => Promise<StackAutomationResult>;
  readonly pullOf: (issue: number) => number;
  readonly tip: (issue: number) => Promise<string>;
  readonly subjects: (issue: number, since: string) => Promise<readonly string[]>;
  readonly cleanup: () => void;
}

export const ticket = (number: number, overrides: Partial<FixtureIssue> = {}): FixtureIssue => ({
  number,
  title: `Deliver part ${number}`,
  body: "## Acceptance criteria\n\n- [ ] Works cleanly.",
  labels: ["ready-for-agent", "factory:run"],
  ...overrides,
});

const createStackProject = async (
  issues: readonly FixtureIssue[],
  stack: Readonly<Record<string, unknown>> = {},
  settings: Readonly<Record<string, unknown>> = {},
): Promise<StackProject> => {
  const project = await createTempProject();
  const parsed = parseRunnerConfig({
    schemaVersion: 1,
    prCopyMode: "deterministic",
    ...settings,
    stack: { mode: "github-native", autoDrain: true, ...stack },
  });
  if (!parsed.ok) throw new Error(parsed.issues.map((issue) => issue.message).join("; "));
  const { config } = parsed;

  const remoteRef = (branch: string): string | null => {
    const path = join(project.remoteDir, "refs", "heads", branch);
    return existsSync(path) ? readFileSync(path, "utf8").trim() : null;
  };
  const github = createFakeGitHub(issues, {
    pageSize: 50,
    checkRunAppSlug: REVIEW_APP,
    ciChecks: [{ name: "ci/check", conclusion: "success" }],
    branchTip: remoteRef,
  });
  const api = { repo: TEST_REPO, client: github.client };
  const policy = queuePolicyFromConfig(config, { approval: { appSlug: REVIEW_APP } });
  const tracker = createGitHubIssueTracker({ ...api, policy });

  const calls: AgentCall[] = [];
  let taken = 0;
  const decisions = new Map<number, ("approve" | "reject")[]>();
  const broken = new Set<string>();

  const answer = (request: AgentRunRequest, text: string): AgentRunResult => {
    if (request.assignment === undefined) throw new Error("the engine always names the role's model");
    const out = simulatedOutput(request.assignment.harness, "ok", request.assignment.modelId, text);
    return { lines: out.lines, exitCode: out.exitCode, timedOut: false };
  };
  const agentGit = (cwd: string, args: readonly string[]) =>
    git(["-c", "user.name=Scripted agent", "-c", "user.email=agent@example.invalid", ...args], { cwd, env: project.gitEnv });

  const runAgent = async (cwd: string, request: AgentRunRequest): Promise<AgentRunResult> => {
    const mode = request.mode ?? "implement";
    const issue = Number(/(\d+)$/.exec(await agentGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]))?.[1]);
    calls.push({ mode, issue, prompt: request.prompt });
    if (broken.delete(mode)) return { lines: [], exitCode: 1, timedOut: false, sandboxFailed: true, error: "simulated sandbox crash" };
    if (mode === "pr-writer") {
      return answer(
        request,
        JSON.stringify({
          title: `Deliver part ${issue} (#${issue})`,
          body: [
            "## Why",
            "",
            `Part ${issue} was missing. Ref: #${issue}.`,
            "",
            "## What shipped",
            "",
            `- Part ${issue} is now available.`,
            "",
            "## Checks",
            "",
            "- Not checked: manual verification steps.",
            "",
            "## Test it yourself",
            "",
            `Covered by automated checks on branch \`factory/issue-${issue}\`.`,
            "",
            "## Decisions needed",
            "",
            "None. This can merge once reviewed.",
            "",
            "## Risk",
            "",
            `**Door:** two-way. **Blast radius:** part-${issue}.txt only.`,
          ].join("\n"),
        }),
      );
    }
    if (mode === "review") {
      const decision = decisions.get(issue)?.shift() ?? "approve";
      const prior = [...request.prompt.matchAll(/^- ID: (\S+) \|/gm)].map((match) => match[1] ?? "");
      const finding = {
        id: "F-1", axis: "correctness", severity: "blocking", file: `part-${issue}.txt`, line: 1,
        summary: "Needs another line", evidence: "Only one line is there", suggestedFix: "Add a line",
      };
      return answer(
        request,
        `<verdict>${JSON.stringify({
          verdict: decision === "approve" ? "approve" : "request-changes",
          summary: "Scripted review.",
          findings: decision === "reject" && prior.length === 0 ? [finding] : [],
          priorFindings: prior.map((id) => ({ id, status: decision === "approve" ? "fixed" : "still-open", evidence: `part-${issue}.txt:1` })),
        })}</verdict>`,
      );
    }
    const file = join(cwd, `part-${issue}.txt`);
    const before = existsSync(file) ? readFileSync(file, "utf8") : "";
    writeFileSync(file, `${before}${mode} ${calls.length}\n`);
    await agentGit(cwd, ["add", "--all"]);
    await agentGit(cwd, ["commit", "--quiet", "-m", mode === "fix" ? `Fix part ${issue}` : `Build part ${issue}`]);
    return answer(request, `Done.\n${COMPLETE_SIGNAL}`);
  };

  const deps: StackAutomationDeps = {
    engine: {
      mode: "simulated",
      writer: brandSimulatedWriter(tracker),
      repositoryId: TEST_REPO,
      tracker,
      workspace: gitWorkspace({
        repoDir: project.repoDir,
        worktreeRoot: project.worktreeRoot,
        checkCommand: project.checkCommand,
        checkLimitMs: 15_000,
        gitEnv: project.gitEnv,
        runAgent,
      }),
      config,
      queuePolicy: policy,
      preflight: {
        kind: "run",
        hostEnv: dummyHostEnvForConfig(config),
        probe: ({ assignment, env, prompt }) => {
          const report = JSON.stringify({
            type: SIMULATION_REPORT,
            harness: assignment.harness,
            promptBytes: Buffer.byteLength(prompt.replace(/\n+$/, ""), "utf8"),
            promptRole: "yes",
            repoInstructions: "yes",
            visibleSecretNames: Object.keys(env).sort().join(","),
          });
          const out = simulatedOutput(assignment.harness, "ok", assignment.modelId, PROBE_ANSWER);
          return Promise.resolve({ lines: [report, ...out.lines], exitCode: out.exitCode, timedOut: false });
        },
      },
      prompt: { skills, checkCommand: project.checkCommand },
    },
    checkpoints: createFileCheckpointStore(join(project.root, "state")),
    repairStates: createFileRepairStateStore(join(project.root, "state")),
    publisher: createGitHubPullRequestPublisher(api),
    checkReporter: createGitHubReviewCheckReporter(api),
    registrar: createGitHubStackRegistrar(api),
    pullBases: createGitHubPullBaseEditor(api),
    changeRequests: createGitHubChangeRequestReader(api),
    restacker: createGitRestacker({ repoDir: project.repoDir, gitEnv: project.gitEnv }),
    runId: "test",
  };
  const branch = (issue: number) => `factory/issue-${issue}`;

  return {
    project,
    github,
    calls,
    takeCalls: () => {
      const labels = calls.slice(taken).map((call) => `${call.mode} ${call.issue}`);
      taken = calls.length;
      return labels;
    },
    reviewer: (issue, ...next) => {
      decisions.set(issue, [...(decisions.get(issue) ?? []), ...next]);
    },
    breakSandboxOnce: (mode) => {
      broken.add(mode);
    },
    runRaw: () => runStackAutomation(deps),
    run: async () => {
      const result = await runStackAutomation(deps);
      if (result.status !== "finished") throw new Error("the stack automation was disabled");
      return result;
    },
    pullOf: (issue) => {
      const created = github.mutations.filter((request) => request.method === "POST" && request.url.endsWith("/pulls"));
      const index = created.findIndex((request) => (request.body as { readonly head?: string }).head === branch(issue));
      if (index < 0) throw new Error(`no PR was opened for issue ${issue}`);
      return index + 1;
    },
    tip: (issue) => project.remoteTip(branch(issue)),
    subjects: async (issue, since) => (await project.remoteLog(branch(issue), since)).map((commit) => commit.subject),
    cleanup: project.cleanup,
  };
};
