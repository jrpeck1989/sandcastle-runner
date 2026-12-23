/** Linear tickets judged on live GitHub evidence, through the tracker factories every command uses. */
import { describe, expect, it } from "vitest";
import { createReadOnlyTrackerFromConfig, createTrackerFromConfig } from "../src/adapters/tracker-factory.ts";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import { queuePolicyFromConfig, type QueuePolicy } from "../src/core/issue-tracker.ts";
import { missing } from "../src/core/pull-evidence.ts";
import { previewQueue, type QueuePreview } from "../src/core/queue-preview.ts";
import { cascadeRestack, type RestackRequest } from "../src/core/restack.ts";
import { TEST_MAIN_SHA, TEST_REPO } from "./helpers/fake-github.ts";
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

const configFor = (mode: "branch" | "github-native", tracker: Readonly<Record<string, unknown>> = {}) => {
  const parsed = parseRunnerConfig({ schemaVersion: 1, tracker: { type: "linear", teamKey: "ENG", ...tracker }, stack: { mode } });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.config;
};

const CREDENTIALS = { LINEAR_API_KEY: LINEAR_KEY, GITHUB_TOKEN };

/** The writable tracker of live runs. Its own default branch is unreadable, so any SHA must come from GitHub. */
const liveTracker = (
  world: LinearOnGitHub,
  mode: "branch" | "github-native",
  options: { readonly env?: Readonly<Record<string, string>>; readonly repo?: string } = {},
) => {
  const config = configFor(mode);
  const policy: QueuePolicy = queuePolicyFromConfig(config, { approval: { appSlug: REVIEW_APP } });
  return createTrackerFromConfig({
    config,
    cwd: "/nonexistent",
    env: options.env ?? CREDENTIALS,
    policy,
    repo: options.repo ?? TEST_REPO,
    defaultBranch: () => Promise.resolve(missing("the caller's checkout was not read")),
    fetchFn: world.fetchFn,
  });
};

const verdictOf = (preview: QueuePreview, id: string) => preview.order.find((entry) => entry.id === id)?.verdict;

describe("Linear tickets with GitHub pull request evidence", () => {
  it.each(["branch", "github-native"] as const)("stacks a dependent ticket on its parent's approved PR in %s mode", async (mode) => {
    const world = createLinearOnGitHub([awaitingTicket("ENG-1"), queuedTicket("ENG-2", { blockedBy: ["ENG-1"] })], {
      pulls: [runnerPull(41, "ENG-1")],
    });

    const snapshot = await liveTracker(world, mode).readQueueSnapshot();

    expect(snapshot).toMatchObject({ trackerType: "linear", scope: "ENG", repository: TEST_REPO });
    expect(snapshot.defaultBranch).toEqual({ status: "loaded", value: { name: "main", sha: TEST_MAIN_SHA } });
    expect(previewQueue(snapshot).next).toMatchObject({
      id: "ENG-2",
      action: { kind: "start", base: { branch: "factory/issue-ENG-1", sha: "1".repeat(40), stack: "PR #41" } },
    });
    expect([...world.linear.mutations, ...world.github.mutations]).toEqual([]);
  });

  it("extends a GitHub Native Stack from its tip", async () => {
    const bottom = runnerPull(41, "ENG-1");
    const world = createLinearOnGitHub(
      [awaitingTicket("ENG-1"), awaitingTicket("ENG-2", { blockedBy: ["ENG-1"] }), queuedTicket("ENG-3", { blockedBy: ["ENG-2"] })],
      { pulls: [bottom, stackedPull(42, "ENG-2", bottom, "ENG-1")], stacks: [{ number: 7, pulls: [41, 42] }] },
    );

    const preview = previewQueue(await liveTracker(world, "github-native").readQueueSnapshot());

    expect(preview.stacks).toEqual([
      { label: "stack #7", layers: [{ pull: 41, ticketId: "ENG-1" }, { pull: 42, ticketId: "ENG-2" }], problem: null },
    ]);
    expect(preview.next?.action).toMatchObject({ base: { branch: "factory/issue-ENG-2", stack: "stack #7" } });
  });

  it("waits while the parent PR has no independent approval", async () => {
    const world = createLinearOnGitHub([awaitingTicket("ENG-1"), queuedTicket("ENG-2", { blockedBy: ["ENG-1"] })], {
      pulls: [runnerPull(41, "ENG-1", { approved: false })],
    });

    const preview = previewQueue(await liveTracker(world, "branch").readQueueSnapshot());

    expect(preview.next).toBeNull();
    expect(verdictOf(preview, "ENG-2")).toMatchObject({ kind: "skip", code: "waiting", reason: expect.stringContaining("no current independent approval") as string });
  });

  it("repairs a formal change request first, then failing checks, before any new work", async () => {
    const world = createLinearOnGitHub([awaitingTicket("ENG-1"), awaitingTicket("ENG-2"), queuedTicket("ENG-3")], {
      pulls: [
        runnerPull(41, "ENG-1", { checks: [{ name: "CI", conclusion: "failure" }] }),
        runnerPull(42, "ENG-2", { reviews: [{ id: 1, state: "CHANGES_REQUESTED", commit: "2".repeat(40) }] }),
      ],
    });

    const preview = previewQueue(await liveTracker(world, "branch").readQueueSnapshot());

    expect(preview.next).toMatchObject({ id: "ENG-2", action: { kind: "repair", repair: "change-request", pull: 42 } });
    expect(verdictOf(preview, "ENG-1")).toMatchObject({ kind: "eligible", action: { kind: "repair", repair: "failing-checks" } });
  });

  it("treats a failing commit status as a failing check", async () => {
    const world = createLinearOnGitHub([awaitingTicket("ENG-1")], {
      pulls: [runnerPull(41, "ENG-1", { status: { state: "failure", total: 1 } })],
    });

    const preview = previewQueue(await liveTracker(world, "branch").readQueueSnapshot());

    expect(preview.next).toMatchObject({ id: "ENG-1", action: { repair: "failing-checks" } });
  });

  it.each([
    ["merged into the main branch", { state: "closed", merged: true }, true],
    ["merged into another stack branch", { state: "closed", merged: true, baseRef: "factory/issue-ENG-9" }, false],
    ["closed without a merge", { state: "closed" }, false],
    ["merged from a fork", { state: "closed", merged: true, headRepo: "somebody/example-repo" }, false],
  ] as const)("checks a merge-required constraint against a PR that was %s", async (_, pull, starts) => {
    const world = createLinearOnGitHub(
      [
        queuedTicket("ENG-1", { labels: [], state: "closed" }),
        queuedTicket("ENG-2", { blockedBy: ["ENG-1"], description: "## Factory constraints\n\n- Requires merge: ENG-1\n" }),
      ],
      { pulls: [runnerPull(41, "ENG-1", pull)] },
    );

    const preview = previewQueue(await liveTracker(world, "branch").readQueueSnapshot());

    if (starts) expect(preview.next).toMatchObject({ id: "ENG-2", action: { base: { branch: "main", sha: TEST_MAIN_SHA } } });
    else expect(verdictOf(preview, "ENG-2")).toMatchObject({ code: "evidence-missing", reason: expect.stringContaining("verified merge") as string });
  });

  it("does not stack on an open, approved parent that the constraints say must merge", async () => {
    const world = createLinearOnGitHub(
      [
        awaitingTicket("ENG-1"),
        queuedTicket("ENG-2", { blockedBy: ["ENG-1"], description: "## Factory constraints\n\n- Requires merge: ENG-1\n" }),
      ],
      { pulls: [runnerPull(41, "ENG-1")] },
    );

    const preview = previewQueue(await liveTracker(world, "branch").readQueueSnapshot());

    expect(verdictOf(preview, "ENG-2")).toMatchObject({ code: "waiting", reason: expect.stringContaining("must merge") as string });
  });

  it("restacks a PR onto the main branch after the PR below it merged", async () => {
    const bottom = runnerPull(41, "ENG-1", { state: "closed", merged: true });
    const world = createLinearOnGitHub([queuedTicket("ENG-1", { state: "closed" }), awaitingTicket("ENG-2")], {
      pulls: [bottom, stackedPull(42, "ENG-2", bottom, "ENG-1")],
    });
    const requests: Pick<RestackRequest, "branch" | "baseBranch">[] = [];
    const bases: unknown[] = [];

    const steps = await cascadeRestack({
      snapshot: await liveTracker(world, "github-native").readQueueSnapshot(),
      restacker: {
        savePublished: () => Promise.resolve(),
        restack: ({ branch, baseBranch }) => {
          requests.push({ branch, baseBranch });
          return Promise.resolve({ status: "up-to-date", tip: "2".repeat(40), baseSha: TEST_MAIN_SHA });
        },
      },
      pullBases: { setPullBase: (...args) => Promise.resolve(void bases.push(args)) },
      beforePush: () => Promise.resolve(),
    });

    expect(requests).toEqual([{ branch: "factory/issue-ENG-2", baseBranch: "main" }]);
    expect(bases).toEqual([[42, "main"]]);
    expect(steps).toMatchObject([{ ticketId: "ENG-2", status: "up-to-date" }]);
  });

  it("starts nothing when GitHub refuses the pull request listing", async () => {
    const world = createLinearOnGitHub([queuedTicket("ENG-1")], { pullsStatus: 403 });

    const preview = previewQueue(await liveTracker(world, "branch").readQueueSnapshot());

    expect(preview.next).toBeNull();
    expect(preview.evidenceGaps.join("\n")).toContain("HTTP 403");
  });

  it("lets a local run without a GitHub token work as before", async () => {
    const world = createLinearOnGitHub([queuedTicket("ENG-1")]);

    const snapshot = await liveTracker(world, "branch", { env: { LINEAR_API_KEY: LINEAR_KEY } }).readQueueSnapshot();

    expect(snapshot.pulls).toEqual({ status: "loaded", value: [] });
    expect(world.github.requests).toEqual([]);
  });
});

describe("read-only Linear tracker without GitHub access", () => {
  const read = (env: Readonly<Record<string, string>>, tracker: Readonly<Record<string, unknown>> = {}) => {
    const world = createLinearOnGitHub([queuedTicket("ENG-1")]);
    return createReadOnlyTrackerFromConfig({
      config: configFor("github-native", tracker),
      cwd: "/nonexistent",
      env: { LINEAR_API_KEY: LINEAR_KEY, ...env },
      fetchFn: world.fetchFn,
    }).readQueueSnapshot();
  };

  it.each([
    ["the token", { GITHUB_REPOSITORY: TEST_REPO }, /GITHUB_TOKEN or GH_TOKEN is not set$/],
    ["the repository", { GITHUB_TOKEN }, /no GitHub repository is known/],
    ["both", {}, /GH_TOKEN is not set and no GitHub repository is known/],
  ])("says that %s is missing instead of reporting no PRs", async (_, env, reason) => {
    const snapshot = await read(env);

    for (const evidence of [snapshot.pulls, snapshot.stacks, snapshot.defaultBranch]) {
      expect(evidence).toEqual({ status: "missing", reason: expect.stringMatching(reason) as string });
    }
  });

  it("leaves lightweight stacks alone, because they need no PRs", async () => {
    expect((await read({}, { lightweightStack: true })).pulls).toEqual({ status: "loaded", value: [] });
  });
});
