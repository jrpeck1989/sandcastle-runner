/** The live stages of the Delivery Workflow for Linear tickets whose code is on GitHub. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runActionStage } from "../src/action/stages.ts";
import { createTempProject, ISOLATED_GIT_ENV, type TempProject } from "../src/adapters/temp-project.ts";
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

describe("live Plan & Claim for Linear", () => {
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
});
