/**
 * A prefixed ticket ID such as `ENG-250` through every step that names a branch:
 * live Plan & Claim against Linear, the delivery engine, and the stack queue
 * with real restacks and repair-state refs. Nothing may shorten it to `250`.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runActionStage } from "../src/action/stages.ts";
import { NO_CHECKPOINTS } from "../src/action/stack-plan.ts";
import { createGitRepairStateStore } from "../src/adapters/git-repair-state-store.ts";
import { createGitRestacker } from "../src/adapters/git-restack.ts";
import { createSimulatedFactory } from "../src/adapters/simulated-factory.ts";
import { createTempProject, type TempProject } from "../src/adapters/temp-project.ts";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import { SIMULATED_REPO, simulatedQueue } from "../src/core/implement-scenarios.ts";
import { baseRecordMessage } from "../src/core/issue-branch.ts";
import { queuePolicyFromConfig, resolveLabelVocabulary, type TrackedTicket } from "../src/core/issue-tracker.ts";
import { loaded, type PullRequestRecord } from "../src/core/pull-evidence.ts";
import { createSimulatedTracker } from "../src/core/simulated-tracker.ts";
import { createStackQueue } from "../src/core/stack-queue.ts";
import { createLinearOnGitHub, GITHUB_TOKEN, LINEAR_KEY } from "./helpers/linear-on-github.ts";

const REPO = "example-org/example-repo";
const LABELS = resolveLabelVocabulary();
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const newProject = async (): Promise<TempProject> => {
  const project = await createTempProject();
  cleanups.push(project.cleanup);
  return project;
};
const newDir = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sandcastle-prefixed-")));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
};
const branchOf = (ticketId: string) => `factory/issue-${ticketId}`;

const ticket = (id: string, overrides: Partial<TrackedTicket> = {}): TrackedTicket => ({
  id,
  displayId: id,
  title: `Deliver ${id}`,
  state: "open",
  labels: [LABELS.readyForAgent, LABELS.run],
  parentId: null,
  subIssueCount: 0,
  body: "## Acceptance criteria\n\n- [ ] Works.",
  blockedBy: { status: "loaded", items: [] },
  blocking: { status: "loaded", items: [] },
  ...overrides,
});

describe("Plan & Claim", { timeout: 60_000 }, () => {
  it("plans a live Linear ticket on a branch with its full identifier", async () => {
    const project = await newProject();
    const world = createLinearOnGitHub(
      [{ id: "ENG-250", title: "Add a greeting", teamKey: "ENG", description: "Greet people.", labels: ["ready-for-agent", "factory:run"] }],
      { defaultBranchSha: await project.remoteTip("main") },
    );
    writeFileSync(
      join(project.repoDir, "sandcastle-runner.config.json"),
      JSON.stringify({ schemaVersion: 1, checks: { command: "true" }, tracker: { type: "linear", teamKey: "ENG" } }),
    );
    const artifactDir = newDir();

    const planned = await runActionStage({
      cwd: project.repoDir,
      fetchFn: world.fetchFn,
      env: {
        INPUT_STAGE: "plan-claim",
        INPUT_MODE: "live",
        "INPUT_DEFAULT-BRANCH": "main",
        "INPUT_ARTIFACT-DIR": artifactDir,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REPOSITORY: REPO,
        GITHUB_ACTOR: "maintainer",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_PROTECTED: "true",
        GITHUB_TOKEN,
        LINEAR_API_KEY: LINEAR_KEY,
      },
    });

    expect(planned.exitCode, planned.stdout + planned.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(artifactDir, "delivery-plan.json"), "utf8"))).toMatchObject({
      ticketId: "ENG-250",
      displayId: "ENG-250",
      branch: "factory/issue-ENG-250",
    });
    expect(world.linear.issuesById.get("ENG-250")?.labels.map((label) => label.name)).toContain("factory:implementing");
  });

  const simulate = async (ticketId: string) =>
    runActionStage({ cwd: newDir(), env: { INPUT_STAGE: "plan-claim", INPUT_MODE: "simulated", INPUT_TICKET: ticketId } });

  it.each([["ENG-250", "ENG-250"], ["250", "#250"]])("plans simulated ticket %s on its own branch", async (ticketId, displayId) => {
    const planned = await simulate(ticketId);
    expect(planned.exitCode).toBe(0);
    expect(JSON.parse(planned.stdout)).toMatchObject({ ticketId, displayId, branch: branchOf(ticketId) });
  });

  it("refuses a malformed simulated ticket", async () => {
    const planned = await simulate("ENG/250");
    expect(planned.exitCode).toBe(1);
    expect(planned.stdout).toContain('"ENG/250" is not a valid ticket ID');
  });
});

describe("the delivery engine", { timeout: 60_000 }, () => {
  /** The practice queue, with its ticket renamed. */
  const deliver = async (id: string) => {
    const tickets = simulatedQueue().map((item) => (item.id === "7" ? { ...item, id, displayId: id } : item));
    const factory = await createSimulatedFactory({ tickets, enablePublishReport: true });
    cleanups.push(factory.cleanup);
    return { factory, run: () => factory.run({ ticketId: id }) };
  };

  it("implements and publishes a prefixed ticket on its full-ID branch", async () => {
    const { factory, run } = await deliver("ENG-250");
    const base = await factory.project.remoteTip("main");

    expect(await run()).toMatchObject({ outcome: "published", ticketId: "ENG-250", branch: "factory/issue-ENG-250", pull: { headRef: "factory/issue-ENG-250" } });
    const commits = await factory.project.remoteLog("factory/issue-ENG-250", base);
    expect(commits.at(-1)?.message).toContain("Start factory work on ENG-250\n");
    expect(commits.at(-1)?.message).toContain("\nFactory-Issue: ENG-250\n");
    expect(await factory.project.remoteHas("factory/issue-250")).toBe(false);
    expect(factory.simulatedGitHost?.pulls()[0]?.body).toContain("git checkout factory/issue-ENG-250`");
  });

  it("starts again instead of publishing a checkpoint saved under the old numeric-only branch", async () => {
    const { factory, run } = await deliver("ENG-250");
    expect(await factory.run({ ticketId: "ENG-250", stopAfterPrCopy: true })).toMatchObject({ outcome: "approved" });
    // Leave what a runner from before full ticket IDs left: the branch and the checkpoint without the team key.
    const tip = await factory.project.remoteTip("factory/issue-ENG-250");
    await factory.project.gitAsPerson(["fetch", "--quiet", "origin"]);
    await factory.project.gitAsPerson(["push", "--quiet", "origin", `${tip}:refs/heads/factory/issue-250`, ":refs/heads/factory/issue-ENG-250"]);
    const saved = await factory.checkpoints.load(SIMULATED_REPO, "ENG-250");
    if (saved === null) throw new Error("expected a checkpoint");
    await factory.checkpoints.save({ ...saved, branch: "factory/issue-250" });
    await factory.tracker.setStage("ENG-250", null);

    expect(await run()).toMatchObject({ outcome: "published", branch: "factory/issue-ENG-250", resumedFromCheckpoint: false });
    expect(factory.simulatedGitHost?.pulls().map((pr) => pr.headRef)).toEqual(["factory/issue-ENG-250"]);
    expect(await factory.project.remoteTip("factory/issue-250")).toBe(tip);
  });

  it.each(["ENG/250", "ENG..250"])("refuses the malformed ID %j before it claims anything", async (id) => {
    const { factory, run } = await deliver(id);
    expect(await run()).toMatchObject({ outcome: "refused", stage: "ticket" });
    expect(factory.tracker.writeLog).toEqual([]);
  });
});

describe("the stack queue", { timeout: 60_000 }, () => {
  const parsed = parseRunnerConfig({ schemaVersion: 1, stack: { mode: "branch" } });
  if (!parsed.ok) throw new Error("the test config is invalid");
  const { config } = parsed;
  const policy = queuePolicyFromConfig(config, { approval: { appSlug: "review-app" } });

  const startBranch = async (project: TempProject, ticketId: string, baseBranch: string): Promise<string> => {
    const sha = await project.remoteTip(baseBranch);
    await project.gitAsPerson(["fetch", "--quiet", "origin"]);
    const marker = await project.gitAsPerson(["commit-tree", `${sha}^{tree}`, "-p", sha], baseRecordMessage({ ticketId, branch: baseBranch, sha }));
    await project.gitAsPerson(["push", "--quiet", "origin", `${marker}:refs/heads/${branchOf(ticketId)}`]);
    return project.pushAsPerson(branchOf(ticketId), `${ticketId}.txt`, `${ticketId}\n`);
  };
  const pull = async (project: TempProject, number: number, ticketId: string, baseRef: string): Promise<PullRequestRecord> => ({
    number,
    state: "open",
    merged: false,
    draft: false,
    headRef: branchOf(ticketId),
    headSha: await project.remoteTip(branchOf(ticketId)),
    headRepo: REPO,
    baseRef,
    baseSha: await project.remoteTip(baseRef),
    createdAt: "2026-12-01T00:00:00Z",
    author: "runner[bot]",
    stack: null,
    checkRuns: loaded([]),
    statuses: loaded({ state: "pending", total: 0 }),
    reviews: loaded([]),
  });
  const queueFor = (project: TempProject, tickets: readonly TrackedTicket[], pulls: readonly PullRequestRecord[] = []) => {
    const tracker = createSimulatedTracker({
      scope: REPO,
      tickets,
      pulls,
      policy,
      defaultBranch: async () => ({ name: "main", sha: await project.remoteTip("main") }),
    });
    const git = { repoDir: project.repoDir, gitEnv: project.gitEnv };
    const refuse = () => Promise.reject(new Error("not expected in this test"));
    const queue = createStackQueue({
      config,
      policy,
      repositoryId: REPO,
      policyDigest: "digest",
      checkpoints: NO_CHECKPOINTS,
      repairStates: createGitRepairStateStore(git),
      changeRequests: { readChangeRequest: refuse },
      restacker: createGitRestacker(git),
      branchExists: (ticketId) => project.remoteHas(branchOf(ticketId)),
      tracker,
      target: tracker,
      registrar: { listStacks: () => Promise.resolve([]), createStack: refuse, addToStack: refuse },
      pullBases: { setPullBase: refuse },
      secrets: [],
    });
    return { queue, tracker };
  };

  it("restacks a prefixed pull request, saves its repair state, and picks it for a new review", async () => {
    const project = await newProject();
    const oldTip = await startBranch(project, "ENG-250", "main");
    const pulls = [await pull(project, 1, "ENG-250", "main")];
    const trunk = await project.pushAsPerson("main", "trunk.txt", "moved\n");
    const { queue } = queueFor(project, [ticket("ENG-250", { labels: [LABELS.readyForAgent, LABELS.run, LABELS.awaitingHuman] })], pulls);

    const next = await queue.advance({});

    const newTip = await project.remoteTip("factory/issue-ENG-250");
    expect(queue.restacks).toMatchObject([{ ticketId: "ENG-250", status: "restacked", oldTip, tip: newTip, base: { branch: "main", sha: trunk } }]);
    expect(next).toMatchObject({ kind: "work", work: { ticket: { id: "ENG-250" }, head: newTip, resume: { kind: "review-first" } } });
    expect(await project.remoteLog("factory/issue-ENG-250", trunk)).toMatchObject([{}, { subject: "Start factory work on ENG-250" }]);
    const saved = createGitRepairStateStore({ repoDir: project.repoDir, gitEnv: project.gitEnv });
    expect(await saved.load(REPO, "ENG-250")).toMatchObject({ ticketId: "ENG-250", needsReview: true, sameWorkTips: [oldTip, newTip] });
    expect(await saved.load(REPO, "250")).toBeNull();
  });

  it("continues a branch that has no pull request yet, after moving it onto the current base", async () => {
    const project = await newProject();
    await startBranch(project, "ENG-250", "main");
    const trunk = await project.pushAsPerson("main", "trunk.txt", "moved\n");
    const { queue } = queueFor(project, [ticket("ENG-250")]);

    const next = await queue.advance({});

    expect(next).toMatchObject({ kind: "work", work: { ticket: { id: "ENG-250" }, base: { branch: "main", sha: trunk } } });
    expect(next.kind === "work" ? next.work.head : null).toBe(await project.remoteTip("factory/issue-ENG-250"));
  });

  it("does not mistake an old numeric-only branch for the ticket's own", async () => {
    const project = await newProject();
    await startBranch(project, "250", "main");
    const { queue } = queueFor(project, [ticket("ENG-250")]);
    expect(await queue.advance({})).toMatchObject({ kind: "work", work: { ticket: { id: "ENG-250" }, head: null, resume: { kind: "engine" } } });
  });

  it("passes over a ticket whose ID cannot name a branch", async () => {
    const project = await newProject();
    const { queue, tracker } = queueFor(project, [ticket("ENG 1"), ticket("ENG-250")]);
    expect(await queue.advance({})).toMatchObject({ kind: "work", work: { ticket: { id: "ENG-250" } } });
    expect(tracker.writeLog).toEqual([]);
  });
});
