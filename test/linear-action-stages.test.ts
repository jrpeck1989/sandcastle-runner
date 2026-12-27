/** The live stages of the Delivery Workflow for Linear tickets whose code is on GitHub. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runActionStage } from "../src/action/stages.ts";
import { createLinearTransport } from "../src/adapters/linear-http.ts";
import { createLinearIssueTracker } from "../src/adapters/linear-tracker.ts";
import { createTempProject, ISOLATED_GIT_ENV, type TempProject } from "../src/adapters/temp-project.ts";
import { runCliAsync } from "../src/cli/index.ts";
import { baseRecordMessage } from "../src/core/issue-branch.ts";
import type { QueuePreview } from "../src/core/queue-preview.ts";
import { readOutputs } from "./helpers/ci-drain.ts";
import { TEST_REPO } from "./helpers/fake-github.ts";
import {
  awaitingTicket,
  createLinearOnGitHub,
  GITHUB_TOKEN,
  LINEAR_KEY,
  queuedTicket,
  REVIEW_APP,
  runnerPull,
  stackedPull,
  type LinearOnGitHub,
} from "./helpers/linear-on-github.ts";

const projects: TempProject[] = [];
afterEach(() => {
  for (const project of projects.splice(0)) project.cleanup();
});

const createProject = async (stack: Readonly<Record<string, unknown>>): Promise<TempProject> => {
  const project = await createTempProject();
  projects.push(project);
  writeFileSync(
    join(project.repoDir, "sandcastle-runner.config.json"),
    JSON.stringify({ schemaVersion: 1, tracker: { type: "linear", teamKey: "ENG" }, stack }),
  );
  return project;
};

const runStage = async (
  project: TempProject,
  world: LinearOnGitHub,
  env: Readonly<Record<string, string>>,
) => {
  const dir = mkdtempSync(join(project.root, "stage-"));
  const artifacts = join(dir, "artifacts");
  mkdirSync(artifacts);
  const outFile = join(dir, "out.txt");
  writeFileSync(outFile, "");
  const result = await runActionStage({
    cwd: project.repoDir,
    fetchFn: world.fetchFn,
    gitRemoteUrl: project.remoteDir,
    env: {
      ...ISOLATED_GIT_ENV,
      INPUT_MODE: "live",
      "INPUT_ARTIFACT-DIR": artifacts,
      GITHUB_OUTPUT: outFile,
      GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
      ...env,
    },
  });
  return { ...result, artifacts, outputs: readOutputs(outFile) };
};

const PLAN_ENV = {
  INPUT_STAGE: "plan-claim",
  "INPUT_DEFAULT-BRANCH": "main",
  "INPUT_REVIEW-APP": REVIEW_APP,
  LINEAR_API_KEY: LINEAR_KEY,
};

const excludedReconciliationWorld = async (
  project: TempProject,
  options: { readonly includeActive: boolean },
): Promise<LinearOnGitHub> => {
  const mainSha = await project.remoteTip("main");
  await project.gitAsPerson(["checkout", "--quiet", "-B", "factory/issue-ENG-8", "origin/main"]);
  await project.gitAsPerson(
    ["commit", "--quiet", "--allow-empty", "-F", "-"],
    baseRecordMessage({ ticketId: "ENG-8", branch: "main", sha: mainSha }),
  );
  await project.gitAsPerson(["push", "--quiet", "origin", "factory/issue-ENG-8:factory/issue-ENG-8"]);
  const eng8Sha = await project.pushAsPerson("factory/issue-ENG-8", "eng8.txt", "open work\n");

  return createLinearOnGitHub(
    [
      awaitingTicket("ENG-1"), // merged into non-main stacked branch
      awaitingTicket("ENG-2"), // closed unmerged PR
      queuedTicket("ENG-3", { labels: ["ready-for-agent", "factory:run", "factory:blocked"] }),
      ...(options.includeActive ? [queuedTicket("ENG-4", { labels: ["ready-for-agent", "factory:run", "factory:implementing"] })] : []),
      queuedTicket("ENG-5", { labels: ["ready-for-agent", "factory:run", "factory:awaiting-human", "factory:blocked"] }),
      queuedTicket("ENG-6", { labels: ["ready-for-agent", "factory:run"] }),
      queuedTicket("ENG-7", { labels: ["ready-for-agent", "factory:done"] }),
      awaitingTicket("ENG-8"), // open Runner PR alongside a merged PR
    ],
    {
      defaultBranchSha: mainSha,
      pulls: [
        runnerPull(41, "ENG-1", { state: "closed", merged: true, baseRef: "factory/issue-ENG-0", baseSha: mainSha }),
        runnerPull(42, "ENG-2", { state: "closed", merged: false, baseRef: "main", baseSha: mainSha }),
        runnerPull(43, "ENG-3", { state: "closed", merged: true, baseRef: "main", baseSha: mainSha }),
        ...(options.includeActive
          ? [runnerPull(44, "ENG-4", { state: "closed", merged: true, baseRef: "main", baseSha: mainSha })]
          : []),
        runnerPull(45, "ENG-5", { state: "closed", merged: true, baseRef: "main", baseSha: mainSha }),
        runnerPull(46, "ENG-6", { state: "closed", merged: true, baseRef: "main", baseSha: mainSha }),
        runnerPull(47, "ENG-7", { state: "closed", merged: true, baseRef: "main", baseSha: mainSha }),
        runnerPull(48, "ENG-8", { state: "closed", merged: true, baseRef: "main", baseSha: mainSha }),
        runnerPull(49, "ENG-8", { state: "open", merged: false, headSha: eng8Sha, baseRef: "main", baseSha: mainSha }),
      ],
    },
  );
};

/** Tickets Linear closed natively. Every one has a merged Runner PR, but only ENG-1's labels may change. */
const nativelyClosedWorld = (mainSha: string): LinearOnGitHub =>
  createLinearOnGitHub(
    [
      awaitingTicket("ENG-1", { stateType: "completed", labels: ["ready-for-agent", "factory:run", "factory:awaiting-human", "backend"] }),
      awaitingTicket("ENG-2", { stateType: "canceled" }),
      queuedTicket("ENG-3", { stateType: "completed", labels: ["ready-for-agent", "factory:awaiting-human", "factory:done"] }),
      queuedTicket("ENG-4", { stateType: "completed" }),
    ],
    {
      defaultBranchSha: mainSha,
      pulls: [41, 42, 43, 44].map((number) =>
        runnerPull(number, `ENG-${String(number - 40)}`, { state: "closed", merged: true, baseRef: "main", baseSha: mainSha }),
      ),
    },
  );

const expectOnlyStaleCompletedReconciled = (world: LinearOnGitHub): void => {
  const issues = [...world.linear.issuesById.values()].map((issue) => [
    issue.id,
    issue.stateType,
    issue.labels.map((label) => label.name),
  ]);
  expect(issues).toEqual([
    ["ENG-1", "completed", ["ready-for-agent", "backend", "factory:done"]],
    ["ENG-2", "canceled", ["ready-for-agent", "factory:run", "factory:awaiting-human"]],
    ["ENG-3", "completed", ["ready-for-agent", "factory:awaiting-human", "factory:done"]],
    ["ENG-4", "completed", ["ready-for-agent", "factory:run"]],
  ]);
  expect(world.linear.mutations.filter((mutation) => mutation.operation === "SetLabels")).toHaveLength(1);
};

describe("live Plan & Claim for Linear", () => {
  it.each([
    ["the next ticket", {}],
    ["a completed ticket by ID", { INPUT_TICKET: "ENG-4" }],
    ["the reconciled ticket by ID", { INPUT_TICKET: "ENG-1" }],
  ])("reconciles a natively completed ticket's stale labels, and claims nothing when asked for %s", async (_, input) => {
    const project = await createProject({ mode: "branch", autoDrain: false });
    const world = nativelyClosedWorld(await project.remoteTip("main"));

    const planned = await runStage(project, world, { ...PLAN_ENV, ...input, GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO });

    expect(planned.exitCode, planned.stdout).toBe(0);
    expect(planned.outputs.should_run).toBe("false");
    expectOnlyStaleCompletedReconciled(world);
  });

  it("claims a dependent ticket on top of its parent's approved PR", async () => {
    const project = await createProject({ mode: "branch" });
    const mainSha = await project.remoteTip("main");
    const parentSha = await project.pushAsPerson("factory/issue-ENG-1", "parent.txt", "from ENG-1\n");
    const parent = runnerPull(41, "ENG-1", { headSha: parentSha, baseSha: mainSha });
    const world = createLinearOnGitHub([awaitingTicket("ENG-1"), queuedTicket("ENG-2", { blockedBy: ["ENG-1"] })], {
      defaultBranchSha: mainSha,
      pulls: [parent],
    });

    const planned = await runStage(project, world, { ...PLAN_ENV, GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO });

    expect(planned.exitCode, planned.stdout).toBe(0);
    expect(planned.outputs).toMatchObject({ ticket_id: "ENG-2", base_branch: "factory/issue-ENG-1", base_sha: parentSha });
    expect(world.linear.issuesById.get("ENG-2")?.labels.map((label) => label.name)).toContain("factory:implementing");
    expect(world.github.mutations).toEqual([]);
  });

  it.each([
    ["the GitHub token", { GITHUB_REPOSITORY: TEST_REPO }, "Missing short-lived GitHub App token"],
    ["the repository slug", { GITHUB_TOKEN }, "Missing repository slug"],
  ])("refuses before it reads Linear when %s is missing", async (_, env, message) => {
    const project = await createProject({ mode: "branch" });
    const world = createLinearOnGitHub([queuedTicket("ENG-1")]);

    const planned = await runStage(project, world, { ...PLAN_ENV, ...env });

    expect(planned.exitCode).toBe(1);
    expect(planned.stdout).toContain(message);
    expect(world.linear.requests).toEqual([]);
  });

  it("reconciles merged main-branch Runner PRs to done and immediately unblocks merge-constrained dependants in the same run", async () => {
    const project = await createProject({ mode: "branch", autoDrain: false });
    const mainSha = await project.remoteTip("main");
    const world = createLinearOnGitHub(
      [
        awaitingTicket("ENG-1", {
          uuid: "uuid-eng-1-plan",
          stateType: "started",
          labels: ["ready-for-agent", "factory:run", "factory:awaiting-human", "backend", "team:core"],
        }),
        queuedTicket("ENG-2", {
          blockedBy: ["ENG-1"],
          description: "## Factory constraints\n\n- Requires merge: ENG-1\n",
        }),
      ],
      {
        defaultBranchSha: mainSha,
        pulls: [runnerPull(41, "ENG-1", { state: "closed", merged: true, baseRef: "main", baseSha: mainSha })],
      },
    );

    const planned = await runStage(project, world, { ...PLAN_ENV, GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO });

    expect(planned.exitCode, planned.stdout).toBe(0);
    expect(planned.outputs).toMatchObject({
      should_run: "true",
      ticket_id: "ENG-2",
      base_branch: "main",
      base_sha: mainSha,
    });
    expect(world.linear.issuesById.get("ENG-1")?.labels.map((label) => label.name)).toEqual([
      "ready-for-agent",
      "backend",
      "team:core",
      "factory:done",
    ]);
    expect(world.linear.issuesById.get("ENG-1")?.stateType).toBe("started");
    expect(world.linear.issuesById.get("ENG-2")?.labels.map((label) => label.name)).toContain("factory:implementing");

    // Subsequent read-only preview produces zero leftover-label reconciliation warnings for ENG-1.
    const previewRes = await runCliAsync(["preview", "--json", "--review-app", REVIEW_APP], {
      cwd: project.repoDir,
      env: { LINEAR_API_KEY: LINEAR_KEY, GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO },
      fetchFn: world.fetchFn,
    });
    expect(previewRes.exitCode, previewRes.stderr).toBe(0);
    const preview = JSON.parse(previewRes.stdout) as QueuePreview;
    expect(preview.reconciliation).toEqual([]);

    // Fail-closed done-label protection still holds on ENG-1 after reconciliation.
    const directTracker = createLinearIssueTracker({
      teamKey: "ENG",
      request: createLinearTransport(LINEAR_KEY, { fetchFn: world.fetchFn }),
    });
    await expect(directTracker.setStage("ENG-1", "implementing")).rejects.toThrow(/done/i);
  });

  it("never reconciles non-main merges, closed unmerged PRs, open-PR duplicates, blocked, active, conflicting, unlabelled, or already-done tickets", async () => {
    const project = await createProject({ mode: "branch", autoDrain: false });
    const world = await excludedReconciliationWorld(project, { includeActive: true });

    const planned = await runStage(project, world, { ...PLAN_ENV, GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO });

    expect(planned.exitCode, planned.stdout).toBe(0);
    expect(planned.outputs.should_run).toBe("false");
    expect(world.linear.mutations).toEqual([]);
  });

  it("enables stack.autoDrain for Linear when stack-drain is true without emitting a GitHub-Issues-only warning", async () => {
    const project = await createProject({ mode: "github-native", autoDrain: true });
    const mainSha = await project.remoteTip("main");
    const world = createLinearOnGitHub([queuedTicket("ENG-1")], { defaultBranchSha: mainSha });

    const planned = await runStage(project, world, {
      ...PLAN_ENV,
      "INPUT_STACK-DRAIN": "true",
      GITHUB_TOKEN,
      GITHUB_REPOSITORY: TEST_REPO,
    });

    expect(planned.exitCode, planned.stdout).toBe(0);
    expect(planned.outputs).toMatchObject({
      should_run: "true",
      ticket_id: "ENG-1",
      auto_drain: "true",
      stack_mode: "github-native",
    });
    expect(planned.stdout).not.toContain("::warning::");
  });
});

describe("live stack registration for Linear", () => {
  const stackEnv = { INPUT_STAGE: "stack", GITHUB_REPOSITORY: TEST_REPO };
  const createWorld = () => {
    const bottom = runnerPull(41, "ENG-1");
    return createLinearOnGitHub([], { pulls: [bottom, stackedPull(42, "ENG-2", bottom, "ENG-1")] });
  };

  it("registers a stack with only the publish token, and never calls Linear", async () => {
    const project = await createProject({ mode: "github-native" });
    const world = createWorld();

    const synced = await runStage(project, world, { ...stackEnv, GITHUB_PUBLISH_TOKEN: GITHUB_TOKEN });

    expect(synced.exitCode, synced.stdout).toBe(0);
    expect(world.github.stackMembers()).toEqual([{ number: 1, pulls: [41, 42] }]);
    expect(world.linear.requests).toEqual([]);
  });

  it("refuses without a GitHub token", async () => {
    const project = await createProject({ mode: "github-native" });

    const synced = await runStage(project, createWorld(), stackEnv);

    expect(synced.exitCode).toBe(1);
    expect(synced.stdout).toContain("GITHUB_PUBLISH_TOKEN");
  });
  it("refuses when LINEAR_API_KEY is exposed to the stack stage", async () => {
    const project = await createProject({ mode: "github-native" });

    const synced = await runStage(project, createWorld(), {
      ...stackEnv,
      GITHUB_PUBLISH_TOKEN: GITHUB_TOKEN,
      LINEAR_API_KEY: LINEAR_KEY,
    });

    expect(synced.exitCode).toBe(1);
    expect(synced.stdout).toContain("LINEAR_API_KEY");
  });
});

describe("live Drain for Linear", () => {
  const planDrain = async () => {
    const project = await createProject({ mode: "github-native", autoDrain: true });
    const mainSha = await project.remoteTip("main");
    const world = createLinearOnGitHub([], { defaultBranchSha: mainSha });
    const planned = await runStage(project, world, { ...PLAN_ENV, GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO });
    expect(planned.exitCode, planned.stdout).toBe(0);
    const drain = (env: Readonly<Record<string, string>>) =>
      runStage(project, world, { INPUT_STAGE: "drain", "INPUT_REVIEW-APP": REVIEW_APP, LINEAR_API_KEY: LINEAR_KEY, ...env, "INPUT_ARTIFACT-DIR": planned.artifacts });
    return { world, drain };
  };

  it("reads the main branch and runner PRs from GitHub", async () => {
    const { world, drain } = await planDrain();
    const before = world.github.requests.length;

    const drained = await drain({ GITHUB_PUBLISH_TOKEN: GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO });

    expect(drained.exitCode, drained.stdout).toBe(0);
    expect(drained.stdout).toContain("**Stopped** (idle)");
    expect(world.github.requests.slice(before).some((request) => request.url.includes("/pulls?"))).toBe(true);
  });

  it.each([
    ["the publish token", { GITHUB_REPOSITORY: TEST_REPO }],
    ["the repository slug", { GITHUB_PUBLISH_TOKEN: GITHUB_TOKEN }],
  ])("refuses when %s is missing", async (_, env) => {
    const { world, drain } = await planDrain();
    const before = world.linear.requests.length;

    const drained = await drain(env);

    expect(drained.exitCode).toBe(1);
    expect(drained.stdout).toContain("requires GITHUB_PUBLISH_TOKEN and a repository slug");
    expect(world.linear.requests).toHaveLength(before);
  });

  it("refuses without LINEAR_API_KEY when draining Linear", async () => {
    const project = await createProject({ mode: "github-native", autoDrain: true });
    const mainSha = await project.remoteTip("main");
    const world = createLinearOnGitHub([], { defaultBranchSha: mainSha });
    const planned = await runStage(project, world, { ...PLAN_ENV, "INPUT_STACK-DRAIN": "true", GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO });
    expect(planned.exitCode, planned.stdout).toBe(0);

    const drained = await runStage(project, world, {
      INPUT_STAGE: "drain",
      "INPUT_REVIEW-APP": REVIEW_APP,
      GITHUB_PUBLISH_TOKEN: GITHUB_TOKEN,
      GITHUB_REPOSITORY: TEST_REPO,
      "INPUT_ARTIFACT-DIR": planned.artifacts,
    });

    expect(drained.exitCode).toBe(1);
    expect(drained.stdout).toContain("LINEAR_API_KEY");
  });

  it("reconciles a merged Runner PR to done before restacking and immediately unblocks a merge-constrained dependant", async () => {
    const project = await createProject({ mode: "github-native", autoDrain: true });
    const mainSha = await project.remoteTip("main");
    const world = createLinearOnGitHub(
      [
        awaitingTicket("ENG-1", {
          uuid: "uuid-eng-1-drain",
          stateType: "started",
          labels: ["ready-for-agent", "factory:run", "factory:awaiting-human", "payments"],
        }),
        queuedTicket("ENG-2", {
          blockedBy: ["ENG-1"],
          description: "## Factory constraints\n\n- Requires merge: ENG-1\n",
        }),
      ],
      {
        defaultBranchSha: mainSha,
        pulls: [runnerPull(41, "ENG-1", { baseRef: "main", baseSha: mainSha })],
      },
    );

    // Plan & Claim runs while PR #41 is still open, so nothing is claimed or reconciled yet.
    const planned = await runStage(project, world, { ...PLAN_ENV, GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO });
    expect(planned.exitCode, planned.stdout).toBe(0);
    expect(planned.outputs.should_run).toBe("false");
    expect(world.linear.mutations).toEqual([]);

    // Now PR #41 merges into main before Drain runs.
    world.github.markMerged(41);

    const drained = await runStage(project, world, {
      INPUT_STAGE: "drain",
      "INPUT_REVIEW-APP": REVIEW_APP,
      LINEAR_API_KEY: LINEAR_KEY,
      GITHUB_PUBLISH_TOKEN: GITHUB_TOKEN,
      GITHUB_REPOSITORY: TEST_REPO,
      "INPUT_ARTIFACT-DIR": planned.artifacts,
    });

    expect(drained.exitCode, drained.stdout).toBe(0);
    expect(drained.outputs).toMatchObject({ continue: "true", outcome: "continue" });
    expect(drained.stdout).toContain("ENG-2");
    expect(world.linear.issuesById.get("ENG-1")?.labels.map((label) => label.name)).toEqual([
      "ready-for-agent",
      "payments",
      "factory:done",
    ]);
    expect(world.linear.issuesById.get("ENG-1")?.stateType).toBe("started");

    // Subsequent preview reports zero reconciliation warnings.
    const previewRes = await runCliAsync(["preview", "--json", "--review-app", REVIEW_APP], {
      cwd: project.repoDir,
      env: { LINEAR_API_KEY: LINEAR_KEY, GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO },
      fetchFn: world.fetchFn,
    });
    expect(previewRes.exitCode, previewRes.stderr).toBe(0);
    expect((JSON.parse(previewRes.stdout) as QueuePreview).reconciliation).toEqual([]);
  });

  it("reconciles a merged bottom Runner PR and restacks the upper stacked PR onto main in the same Drain pass", async () => {
    const project = await createProject({ mode: "github-native", autoDrain: true });
    const mainBefore = await project.remoteTip("main");
    const parentSha = await project.pushAsPerson("factory/issue-ENG-1", "parent.txt", "from ENG-1\n");
    await project.gitAsPerson(["checkout", "--quiet", "-B", "factory/issue-ENG-2", "origin/factory/issue-ENG-1"]);
    await project.gitAsPerson(
      ["commit", "--quiet", "--allow-empty", "-F", "-"],
      baseRecordMessage({ ticketId: "ENG-2", branch: "factory/issue-ENG-1", sha: parentSha }),
    );
    await project.gitAsPerson(["push", "--quiet", "origin", "factory/issue-ENG-2:factory/issue-ENG-2"]);
    const childSha = await project.pushAsPerson("factory/issue-ENG-2", "child.txt", "from ENG-2\n");
    const mainAfter = await project.pushAsPerson("main", "parent.txt", "from ENG-1\n");
    const bottom = runnerPull(41, "ENG-1", { headSha: parentSha, baseRef: "main", baseSha: mainBefore });
    const top = stackedPull(42, "ENG-2", bottom, "ENG-1");
    const topWithRealSha = { ...top, headSha: childSha };

    const world = createLinearOnGitHub(
      [awaitingTicket("ENG-1", { uuid: "uuid-eng-1-stack" }), awaitingTicket("ENG-2", { blockedBy: ["ENG-1"] })],
      {
        defaultBranchSha: mainAfter,
        pulls: [bottom, topWithRealSha],
        stacks: [{ number: 1, pulls: [41, 42] }],
      },
    );

    const planned = await runStage(project, world, { ...PLAN_ENV, GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO });
    expect(planned.exitCode, planned.stdout).toBe(0);
    expect(planned.outputs.should_run).toBe("false");

    world.github.markMerged(41);

    const drained = await runStage(project, world, {
      INPUT_STAGE: "drain",
      "INPUT_REVIEW-APP": REVIEW_APP,
      LINEAR_API_KEY: LINEAR_KEY,
      GITHUB_PUBLISH_TOKEN: GITHUB_TOKEN,
      GITHUB_REPOSITORY: TEST_REPO,
      "INPUT_ARTIFACT-DIR": planned.artifacts,
    });

    expect(drained.exitCode, drained.stdout).toBe(0);
    expect(world.linear.issuesById.get("ENG-1")?.labels.map((label) => label.name)).toEqual([
      "ready-for-agent",
      "factory:done",
    ]);
    expect(world.github.pull(42).baseRef).toBe("main");
    expect(drained.stdout).toContain("PR #42 was restacked onto `main`");
    expect(drained.outputs.continue).toBe("true");
  });

  it("reconciles a ticket that Linear completed when its PR merged, and leaves the other natively closed tickets alone", async () => {
    const project = await createProject({ mode: "github-native", autoDrain: true });
    const mainSha = await project.remoteTip("main");
    const before = createLinearOnGitHub([], { defaultBranchSha: mainSha });
    const planned = await runStage(project, before, { ...PLAN_ENV, GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO });
    expect(planned.exitCode, planned.stdout).toBe(0);

    const world = nativelyClosedWorld(mainSha);
    const drained = await runStage(project, world, {
      INPUT_STAGE: "drain",
      "INPUT_REVIEW-APP": REVIEW_APP,
      LINEAR_API_KEY: LINEAR_KEY,
      GITHUB_PUBLISH_TOKEN: GITHUB_TOKEN,
      GITHUB_REPOSITORY: TEST_REPO,
      "INPUT_ARTIFACT-DIR": planned.artifacts,
    });

    expect(drained.exitCode, drained.stdout).toBe(0);
    expect(drained.outputs.continue).not.toBe("true");
    expectOnlyStaleCompletedReconciled(world);
  });

  it("leaves non-main merges, closed unmerged PRs, open-PR duplicates, blocked, conflicting, unlabelled, and already-done tickets untouched during Drain", async () => {
    const project = await createProject({ mode: "github-native", autoDrain: true });
    const world = await excludedReconciliationWorld(project, { includeActive: false });

    const planned = await runStage(project, world, { ...PLAN_ENV, GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO });
    expect(planned.exitCode, planned.stdout).toBe(0);
    expect(world.linear.mutations).toEqual([]);

    const drained = await runStage(project, world, {
      INPUT_STAGE: "drain",
      "INPUT_REVIEW-APP": REVIEW_APP,
      LINEAR_API_KEY: LINEAR_KEY,
      GITHUB_PUBLISH_TOKEN: GITHUB_TOKEN,
      GITHUB_REPOSITORY: TEST_REPO,
      "INPUT_ARTIFACT-DIR": planned.artifacts,
    });

    expect(drained.exitCode, drained.stdout).toBe(0);
    expect(world.linear.mutations).toEqual([]);
  });
});
