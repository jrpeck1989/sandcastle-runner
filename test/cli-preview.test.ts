import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCliAsync } from "../src/cli/index.ts";
import type { ReadOnlyIssueTracker } from "../src/core/issue-tracker.ts";
import { DEFAULT_QUEUE_POLICY } from "../src/core/issue-tracker.ts";
import { loaded } from "../src/core/pull-evidence.ts";
import type { QueuePreview } from "../src/core/queue-preview.ts";
import { createFakeGitHub, TEST_MAIN_SHA, TEST_REPO } from "./helpers/fake-github.ts";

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
});
