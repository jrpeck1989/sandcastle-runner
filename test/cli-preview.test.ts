import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git } from "../src/adapters/git.ts";
import { runCliAsync } from "../src/cli/index.ts";
import type { ReadOnlyIssueTracker } from "../src/core/issue-tracker.ts";
import { DEFAULT_QUEUE_POLICY } from "../src/core/issue-tracker.ts";
import { loaded } from "../src/core/pull-evidence.ts";
import type { QueuePreview } from "../src/core/queue-preview.ts";
import { createFakeGitHub, TEST_MAIN_SHA, TEST_REPO } from "./helpers/fake-github.ts";
import { createFakeLinearServer } from "./helpers/fake-linear.ts";
import {
  awaitingTicket,
  createLinearOnGitHub,
  GITHUB_TOKEN,
  LINEAR_KEY,
  queuedTicket,
  REVIEW_APP,
  runnerPull,
} from "./helpers/linear-on-github.ts";

describe("CLI preview subcommand", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "sandcastle-preview-cli-"));
    tempDirs.push(dir);
    return dir;
  };

  it("renders read-only Markdown showing next candidate, resolved base branch, and skip reasons with zero mutations", async () => {
    const dir = makeTempDir();
    const summaryFile = join(dir, "step-summary.md");
    const fake = createFakeGitHub(
      [
        { number: 1, title: "Spec", subIssues: 2 },
        { number: 2, title: "Ready task", parent: 1, labels: ["ready-for-agent", "factory:run"] },
        { number: 3, title: "Human task", parent: 1, labels: ["ready-for-human", "factory:run"] },
        { number: 4, title: "Blocked task", parent: 1, labels: ["ready-for-agent", "factory:run", "factory:blocked"] },
      ],
      { repo: TEST_REPO },
    );

    const result = await runCliAsync(["preview", "--repo", TEST_REPO], {
      cwd: dir,
      env: { GITHUB_TOKEN: "test-token-value", GITHUB_STEP_SUMMARY: summaryFile },
      fetchFn: fake.fetchFn,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(fake.mutations).toEqual([]);
    expect(result.stdout).toContain("read-only");
    expect(result.stdout).toContain("#2 Ready task");
    expect(result.stdout).toContain("main");
    expect(result.stdout).toContain("human-only");
    expect(result.stdout).toContain("factory-blocked");
    expect(readFileSync(summaryFile, "utf8")).toContain("#2 Ready task");
  });

  it("outputs deterministic JSON with resolved stacked base branch and honors project config", async () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        tracker: {
          type: "github-issues",
          ticketFilter: "child-only",
          labelPrefix: "bot",
          labels: { readyForAgent: "agent-ready" },
        },
        stack: { mode: "branch", maxStacks: 3, maxPullsPerStack: 4 },
      }),
    );

    const prSha = "33334444".padEnd(40, "c");
    const fake = createFakeGitHub(
      [
        { number: 1, title: "Parent Spec", subIssues: 2 },
        {
          number: 10,
          title: "Base Task",
          parent: 1,
          labels: ["agent-ready", "bot:run", "bot:awaiting-human"],
        },
        {
          number: 11,
          title: "Stacked Task",
          parent: 1,
          labels: ["agent-ready", "bot:run"],
          blockedBy: [10],
        },
        {
          number: 12,
          title: "Orphan Leaf",
          parent: null,
          labels: ["agent-ready", "bot:run"],
        },
      ],
      {
        repo: TEST_REPO,
        pulls: [
          {
            number: 80,
            issue: 10,
            headSha: prSha,
            checks: [
              { name: "CI", conclusion: "success" },
              {
                name: "factory/independent-review",
                conclusion: "success",
                app: "review-app",
                externalId: `pr-80:${TEST_MAIN_SHA}`,
              },
            ],
          },
        ],
      },
    );

    const result = await runCliAsync(["preview", "--json", "--review-app", "review-app"], {
      cwd: dir,
      env: { GITHUB_TOKEN: "test-token-value", GITHUB_REPOSITORY: TEST_REPO },
      fetchFn: fake.fetchFn,
    });

    expect(result.exitCode).toBe(0);
    expect(fake.mutations).toEqual([]);
    const parsed = JSON.parse(result.stdout) as QueuePreview;
    expect(parsed.next?.id).toBe("11");
    expect(parsed.next?.action).toEqual({
      kind: "start",
      base: { branch: "factory/issue-10", sha: prSha, stack: "PR #80" },
    });
    expect(parsed.order.find((entry) => entry.id === "12")?.verdict).toMatchObject({
      kind: "skip",
      code: "not-a-child",
    });
  });

  it("explains an explicitly requested --issue including missing issues", async () => {
    const dir = makeTempDir();
    const fake = createFakeGitHub([], { repo: TEST_REPO });

    const result = await runCliAsync(["preview", "--repo", TEST_REPO, "--issue", "#404", "--json"], {
      cwd: dir,
      env: { GITHUB_TOKEN: "test-token-value" },
      fetchFn: fake.fetchFn,
    });

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as QueuePreview;
    expect(parsed.next).toBeNull();
    expect(parsed.explicit).toMatchObject({
      id: "404",
      verdict: { kind: "skip", code: "not-an-issue" },
    });
  });

  it("works with any injected ReadOnlyIssueTracker implementation", async () => {
    const dir = makeTempDir();
    const fakeLinearTracker: ReadOnlyIssueTracker = {
      trackerType: "linear",
      readQueueSnapshot: (opts) =>
        Promise.resolve({
          trackerType: "linear",
          scope: "ENG",
          tickets: [
            {
              id: "ENG-12",
              displayId: "ENG-12",
              title: "Add Linear preview support",
              state: "open",
              labels: ["ready-for-agent", "factory:run"],
              parentId: null,
              subIssueCount: 0,
              body: "",
              blockedBy: { status: "loaded", items: [] },
              blocking: { status: "loaded", items: [] },
            },
          ],
          explicit: null,
          defaultBranch: loaded({ name: "main", sha: TEST_MAIN_SHA }),
          pulls: loaded([]),
          stacks: loaded([]),
          policy: opts?.policy ?? DEFAULT_QUEUE_POLICY,
        }),
      readComments: () => Promise.resolve([]),
      readParentSpec: () => Promise.resolve(null),
    };

    const result = await runCliAsync(["preview", "--json"], {
      cwd: dir,
      env: {},
      tracker: fakeLinearTracker,
    });

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as QueuePreview;
    expect(parsed.next?.id).toBe("ENG-12");
    expect(parsed.next?.displayId).toBe("ENG-12");
  });

  it("fails cleanly without leaking tokens when credentials or arguments are invalid", async () => {
    const dir = makeTempDir();
    const missingToken = await runCliAsync(["preview", "--repo", TEST_REPO], {
      cwd: dir,
      env: {},
    });
    expect(missingToken.exitCode).toBe(1);
    expect(missingToken.stderr).toContain("GITHUB_TOKEN");

    const secretToken = "super-secret-token-value-12345";
    const badRepo = await runCliAsync(["preview", "--repo", "not a repo"], {
      cwd: dir,
      env: { GITHUB_TOKEN: secretToken },
    });
    expect(badRepo.exitCode).toBe(1);
    expect(badRepo.stderr).not.toContain(secretToken);
  });

  it("runs read-only preview against Linear in queue, targeted, and lightweight stack modes with zero mutations", async () => {
    const dir = makeTempDir();
    const apiKey = "test-linear-secret-key-54321";
    writeFileSync(
      join(dir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        tracker: {
          type: "linear",
          teamKey: "ENG",
          ticketFilter: "leaf",
          labelPrefix: "sandcastle",
          labels: { awaitingHuman: "sandcastle:awaiting-human-test" },
          lightweightStack: true,
        },
        stack: { mode: "branch", maxStacks: 3, maxPullsPerStack: 4 },
      }),
    );

    const fake = createFakeLinearServer(
      [
        {
          id: "ENG-10",
          title: "Base API",
          labels: ["ready-for-agent", "sandcastle:run", "sandcastle:awaiting-human-test"],
          branchName: "sandcastle/ENG-10",
        },
        {
          id: "ENG-11",
          title: "Stacked UI",
          labels: ["ready-for-agent", "sandcastle:run"],
          blockedBy: ["ENG-10"],
        },
        {
          id: "ENG-99",
          title: "Unrelated task",
          labels: ["ready-for-agent", "sandcastle:run"],
        },
      ],
      { apiKey, teamKey: "ENG" },
    );

    const queueRes = await runCliAsync(["preview", "--json"], {
      cwd: dir,
      env: { LINEAR_API_KEY: apiKey },
      fetchFn: fake.fetchFn,
    });
    expect(queueRes.exitCode).toBe(0);
    expect(fake.mutations).toEqual([]);
    const queueParsed = JSON.parse(queueRes.stdout) as QueuePreview;
    expect(queueParsed.next?.id).toBe("ENG-11");
    expect(queueParsed.next?.action).toMatchObject({
      kind: "start",
      base: { branch: "sandcastle/ENG-10" },
    });

    const targetedRes = await runCliAsync(["preview", "--tickets", "ENG-11", "--json"], {
      cwd: dir,
      env: { LINEAR_API_KEY: apiKey },
      fetchFn: fake.fetchFn,
    });
    expect(targetedRes.exitCode).toBe(0);
    expect(fake.mutations).toEqual([]);
    const targetedParsed = JSON.parse(targetedRes.stdout) as QueuePreview;
    expect(targetedParsed.order.map((e) => e.id).sort()).toEqual(["ENG-10", "ENG-11"]);
    expect(targetedParsed.next?.id).toBe("ENG-11");

    const missingKey = await runCliAsync(["preview"], { cwd: dir, env: {} });
    expect(missingKey.exitCode).toBe(1);
    expect(missingKey.stderr).toContain("LINEAR_API_KEY");
  });

  it("auto-discovers a single-team Linear workspace when teamKey is omitted, refuses multi-team/zero-team workspaces, and infers explicit/targeted ticket IDs", async () => {
    const dir = makeTempDir();
    const apiKey = "test-linear-autodiscover-secret-67890";
    const github = createFakeGitHub([]);
    const previewEnv = { LINEAR_API_KEY: apiKey, GITHUB_TOKEN, GITHUB_REPOSITORY: TEST_REPO };
    const routeFetch = (linearFetch: typeof fetch): typeof fetch => (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      return url.includes("api.linear.app") ? linearFetch(input, init) : github.fetchFn(input, init);
    };
    writeFileSync(
      join(dir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        tracker: { type: "linear" },
      }),
    );

    const singleTeamFake = createFakeLinearServer(
      [
        {
          id: "OPS-250",
          title: "Single-team task",
          teamKey: "OPS",
          labels: ["ready-for-agent", "factory:run"],
        },
      ],
      {
        apiKey,
        teams: [{ id: "team-uuid-ops", key: "OPS" }],
      },
    );

    const singleRes = await runCliAsync(["preview", "--json"], {
      cwd: dir,
      env: previewEnv,
      fetchFn: routeFetch(singleTeamFake.fetchFn),
    });
    expect(singleRes.exitCode).toBe(0);
    expect(singleRes.stderr).toBe("");
    expect(singleTeamFake.mutations).toEqual([]);
    expect(github.mutations).toEqual([]);
    const singleParsed = JSON.parse(singleRes.stdout) as QueuePreview;
    expect(singleParsed.next?.id).toBe("OPS-250");

    const multiTeamFake = createFakeLinearServer(
      [
        { id: "ENG-10", title: "ENG task", teamKey: "ENG", labels: ["ready-for-agent", "factory:run"] },
        { id: "OPS-250", title: "OPS task", teamKey: "OPS", labels: ["ready-for-agent", "factory:run"] },
      ],
      {
        apiKey,
        teams: [
          { id: "team-uuid-ops", key: "OPS" },
          { id: "team-uuid-eng", key: "ENG" },
        ],
      },
    );

    const multiFail = await runCliAsync(["preview", "--json"], {
      cwd: dir,
      env: previewEnv,
      fetchFn: routeFetch(multiTeamFake.fetchFn),
    });
    expect(multiFail.exitCode).toBe(1);
    expect(multiFail.stderr).toContain("ENG, OPS");
    expect(multiFail.stderr).toContain("tracker.teamKey");
    expect(multiFail.stderr).not.toContain(apiKey);
    expect(multiTeamFake.mutations).toEqual([]);

    // Explicit --issue lookup still infers OPS in a multi-team workspace without teamKey.
    const explicitRes = await runCliAsync(["preview", "--issue", "OPS-250", "--json"], {
      cwd: dir,
      env: previewEnv,
      fetchFn: routeFetch(multiTeamFake.fetchFn),
    });
    expect(explicitRes.exitCode).toBe(0);
    expect(multiTeamFake.mutations).toEqual([]);
    const explicitParsed = JSON.parse(explicitRes.stdout) as QueuePreview;
    expect(explicitParsed.next?.id).toBe("OPS-250");
    expect(explicitParsed.explicit?.id).toBe("OPS-250");

    // Targeted --tickets lookup also infers OPS without teamKey.
    const targetedRes = await runCliAsync(["preview", "--tickets", "OPS-250", "--json"], {
      cwd: dir,
      env: previewEnv,
      fetchFn: routeFetch(multiTeamFake.fetchFn),
    });
    expect(targetedRes.exitCode).toBe(0);
    expect((JSON.parse(targetedRes.stdout) as QueuePreview).next?.id).toBe("OPS-250");

    const zeroTeamFake = createFakeLinearServer([], { apiKey, teams: [] });
    const zeroFail = await runCliAsync(["preview"], {
      cwd: dir,
      env: previewEnv,
      fetchFn: routeFetch(zeroTeamFake.fetchFn),
    });
    expect(zeroFail.exitCode).toBe(1);
    expect(zeroFail.stderr).toMatch(/no linear teams/i);
    expect(zeroTeamFake.mutations).toEqual([]);
  });

  describe("against Linear tickets whose code is on GitHub", () => {
    const changeRequest = { id: 1, state: "CHANGES_REQUESTED", commit: "3".repeat(40) };
    const createWorld = () =>
      createLinearOnGitHub(
        [awaitingTicket("ENG-1"), queuedTicket("ENG-2", { blockedBy: ["ENG-1"] }), awaitingTicket("ENG-3")],
        { pulls: [runnerPull(41, "ENG-1"), runnerPull(43, "ENG-3", { reviews: [changeRequest] })] },
      );
    const preview = (cwd: string, fetchFn: typeof fetch, env: Readonly<Record<string, string>>, ...args: readonly string[]) =>
      runCliAsync(["preview", "--tracker", "linear", "--team", "ENG", "--review-app", REVIEW_APP, ...args], {
        cwd,
        env: { LINEAR_API_KEY: LINEAR_KEY, ...env },
        fetchFn,
      });

    it.each(["branch", "github-native"])("shows stacks, approvals, and change requests in %s mode with zero mutations", async (mode) => {
      const world = createWorld();

      const result = await preview(makeTempDir(), world.fetchFn, { GITHUB_TOKEN }, "--repo", TEST_REPO, "--stack-mode", mode);

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("- PR #41: PR #41 (ENG-1)");
      expect(result.stdout).toContain("PR #41 passed independent review and checks");
      expect(result.stdout).toContain("extend PR #41 from factory/issue-ENG-1");
      expect(result.stdout).toContain("**Next candidate:** ENG-3");
      expect(result.stdout).toContain("maintainer requested changes on PR #43");
      expect(result.stdout).not.toContain("Evidence gaps");
      expect([...world.linear.mutations, ...world.github.mutations]).toEqual([]);
    });

    it("finds the repository from the git origin", async () => {
      const dir = makeTempDir();
      await git(["init", "--quiet"], { cwd: dir });
      await git(["remote", "add", "origin", `git@github.com:${TEST_REPO}.git`], { cwd: dir });

      const result = await preview(dir, createWorld().fetchFn, { GH_TOKEN: GITHUB_TOKEN }, "--json");

      expect(result.exitCode, result.stderr).toBe(0);
      expect((JSON.parse(result.stdout) as QueuePreview).stacks).toHaveLength(2);
    });

    it.each([
      ["no GitHub token or repository", {}, "GITHUB_TOKEN or GH_TOKEN is not set and no GitHub repository is known"],
      ["no repository", { GITHUB_TOKEN }, "no GitHub repository is known"],
      ["no GitHub token", { GITHUB_REPOSITORY: TEST_REPO }, "GITHUB_TOKEN or GH_TOKEN is not set"],
    ])("reports an evidence gap with %s", async (_, env, reason) => {
      const world = createWorld();

      const result = await preview(makeTempDir(), world.fetchFn, env);

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("### Evidence gaps");
      expect(result.stdout).toMatch(new RegExp(`Pull requests: not read from GitHub: .*${reason}`));
      expect(result.stdout).toContain("ENG-2");
      expect(result.stdout).toContain("**Next candidate:** none");
      expect(world.github.requests).toEqual([]);
    });

    it("never mutates Linear tickets even when a merged main-branch Runner PR is present", async () => {
      const world = createLinearOnGitHub(
        [
          awaitingTicket("ENG-1", { labels: ["ready-for-agent", "factory:run", "factory:awaiting-human", "backend"] }),
          queuedTicket("ENG-2", { blockedBy: ["ENG-1"] }),
        ],
        {
          pulls: [runnerPull(41, "ENG-1", { state: "closed", merged: true, baseRef: "main" })],
        },
      );

      const result = await preview(makeTempDir(), world.fetchFn, { GITHUB_TOKEN }, "--repo", TEST_REPO, "--json");

      expect(result.exitCode, result.stderr).toBe(0);
      expect(world.linear.mutations).toEqual([]);
      expect(world.github.mutations).toEqual([]);
      expect(world.linear.issuesById.get("ENG-1")?.labels.map((label) => label.name)).toEqual([
        "ready-for-agent",
        "factory:run",
        "factory:awaiting-human",
        "backend",
      ]);
    });
  });

  it("runs read-only preview against local-markdown ticket files without modifying disk", async () => {
    const dir = makeTempDir();
    const ticketsDir = join(dir, "tickets");
    writeFileSync(
      join(dir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        tracker: {
          type: "local-markdown",
          directory: "tickets",
          ticketFilter: "leaf",
          lightweightStack: true,
        },
        stack: { mode: "branch", maxStacks: 3, maxPullsPerStack: 4 },
      }),
    );

    const { mkdirSync } = await import("node:fs");
    mkdirSync(ticketsDir);
    const t1Content = [
      "---",
      "id: LOCAL-1",
      "title: Setup schema",
      "labels: [ready-for-agent, factory:run, factory:awaiting-human]",
      "branch: factory/issue-LOCAL-1",
      "---",
      "",
      "Schema work.",
      "",
    ].join("\n");
    const t2Content = [
      "---",
      "id: LOCAL-2",
      "title: Wire endpoints",
      "labels: [ready-for-agent, factory:run]",
      "blockedBy: [LOCAL-1]",
      "---",
      "",
      "Endpoint work.",
      "",
    ].join("\n");
    writeFileSync(join(ticketsDir, "LOCAL-1.md"), t1Content);
    writeFileSync(join(ticketsDir, "LOCAL-2.md"), t2Content);

    const res = await runCliAsync(["preview", "--json"], { cwd: dir, env: {} });
    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe("");
    const parsed = JSON.parse(res.stdout) as QueuePreview;
    expect(parsed.next?.id).toBe("LOCAL-2");
    expect(parsed.next?.action).toMatchObject({
      kind: "start",
      base: { branch: "factory/issue-LOCAL-1" },
    });
    // Strictly read-only: files on disk are byte-for-byte unchanged.
    expect(readFileSync(join(ticketsDir, "LOCAL-1.md"), "utf8")).toBe(t1Content);
    expect(readFileSync(join(ticketsDir, "LOCAL-2.md"), "utf8")).toBe(t2Content);

    // Also works without a config file when --tracker and --dir flags are passed.
    const flagRes = await runCliAsync(
      ["preview", "--tracker", "local-markdown", "--dir", ticketsDir, "--lightweight-stack", "--json"],
      { cwd: makeTempDir(), env: {} },
    );
    expect(flagRes.exitCode).toBe(0);
    expect((JSON.parse(flagRes.stdout) as QueuePreview).next?.id).toBe("LOCAL-2");
  });
});
