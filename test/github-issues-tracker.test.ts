import { describe, expect, it } from "vitest";
import { createGitHubReadOnlyTransport, readAllPages } from "../src/adapters/github-http.ts";
import {
  createGitHubIssueTracker,
  createReadOnlyGitHubIssueTracker,
} from "../src/adapters/github-issues-tracker.ts";
import { DEFAULT_QUEUE_POLICY } from "../src/core/issue-tracker.ts";
import { previewQueue } from "../src/core/queue-preview.ts";
import { createFakeGitHub, TEST_MAIN_SHA, TEST_REPO } from "./helpers/fake-github.ts";

describe("github-http transport security", () => {
  it("refuses requests and pagination links outside the configured GitHub API origin", async () => {
    const get = createGitHubReadOnlyTransport("test-token", () =>
      Promise.resolve(
        new Response(JSON.stringify([{ number: 1 }]), {
          status: 200,
          headers: { link: '<https://evil.example/page2>; rel="next"' },
        }),
      ),
    );

    await expect(get("https://evil.example/repos/a/b")).rejects.toThrow("outside the GitHub API");
    await expect(readAllPages(get, "https://api.github.com/repos/a/b/issues")).rejects.toThrow(
      "unexpected pagination link",
    );
  });
});

describe("GitHub Issues adapter", () => {
  it("paginates issues, dependencies, pulls, and checks while performing zero mutations during preview", async () => {
    const fake = createFakeGitHub(
      [
        { number: 1, title: "Parent spec", body: "Full spec body", subIssues: 3 },
        {
          number: 2,
          title: "First task",
          parent: 1,
          labels: ["ready-for-agent", "factory:run", "factory:awaiting-human"],
        },
        {
          number: 3,
          title: "Second task",
          parent: 1,
          labels: ["ready-for-agent", "factory:run"],
          blockedBy: [2],
        },
        {
          number: 4,
          title: "Unrelated task",
          parent: 1,
          labels: ["ready-for-agent"],
        },
      ],
      {
        pageSize: 1,
        pulls: [
          {
            number: 71,
            issue: 2,
            headSha: "11112222".padEnd(40, "a"),
            checks: [
              { name: "CI", conclusion: "success" },
              {
                name: "factory/independent-review",
                conclusion: "success",
                app: "review-app",
                externalId: `pr-71:${TEST_MAIN_SHA}`,
              },
            ],
          },
        ],
      },
    );

    const tracker = createReadOnlyGitHubIssueTracker({
      repo: TEST_REPO,
      get: fake.client.get,
      policy: {
        ...DEFAULT_QUEUE_POLICY,
        ticketFilter: "child-only",
        stackMode: "branch",
        approval: { checkName: "factory/independent-review", appSlug: "review-app", required: true },
      },
    });

    const snapshot = await tracker.readQueueSnapshot();
    const preview = previewQueue(snapshot);

    expect(fake.mutations).toEqual([]);
    // Does not query /stacks in branch mode.
    expect(fake.requests.some((r) => r.url.includes("/stacks"))).toBe(false);
    expect(preview.next?.id).toBe("3");
    expect(preview.next?.action).toEqual({
      kind: "start",
      base: { branch: "factory/issue-2", sha: "11112222".padEnd(40, "a"), stack: "PR #71" },
    });
  });

  it("marks truncated dependency reads and check-run count mismatches as missing evidence", async () => {
    const fake = createFakeGitHub(
      [
        {
          number: 10,
          parent: 1,
          labels: ["ready-for-agent", "factory:run"],
          blockedBy: [11],
          totalBlockedBy: 3,
        },
        { number: 11, parent: 1, labels: ["ready-for-agent", "factory:run"] },
      ],
      { pageSize: 2 },
    );

    const tracker = createReadOnlyGitHubIssueTracker({
      repo: TEST_REPO,
      get: fake.client.get,
    });

    const preview = previewQueue(await tracker.readQueueSnapshot());
    expect(preview.order.find((e) => e.id === "10")?.verdict).toMatchObject({
      kind: "skip",
      code: "dependencies-unknown",
    });

    const checkMismatchFake = createFakeGitHub(
      [{ number: 12, parent: 1, labels: ["ready-for-agent", "factory:run", "factory:awaiting-human"] }],
      {
        pulls: [
          {
            number: 72,
            issue: 12,
            headSha: "55556666".padEnd(40, "d"),
            checks: [{ name: "CI", conclusion: "success" }],
            checkTotal: 4,
          },
        ],
      },
    );
    const checkMismatchTracker = createReadOnlyGitHubIssueTracker({
      repo: TEST_REPO,
      get: checkMismatchFake.client.get,
      policy: {
        ...DEFAULT_QUEUE_POLICY,
        ticketFilter: "child-only",
        stackMode: "branch",
        approval: { checkName: "factory/independent-review", appSlug: "review-app", required: true },
      },
    });
    const checkMismatchPreview = previewQueue(await checkMismatchTracker.readQueueSnapshot());
    expect(checkMismatchPreview.order.find((e) => e.id === "12")?.verdict).toMatchObject({
      kind: "skip",
      code: "evidence-missing",
    });
  });

  it("reads parent specs, paginates comments, transitions stage labels idempotently, and posts handovers", async () => {
    const fake = createFakeGitHub([
      { number: 1, title: "Spec", body: "Parent constraints", subIssues: 1 },
      {
        number: 2,
        title: "Task",
        parent: 1,
        labels: ["ready-for-agent", "factory:run"],
        comments: [
          { login: "alice", association: "OWNER", body: "Use strict types" },
          { login: "bot", type: "Bot", association: "NONE", body: "Automated noise" },
        ],
      },
    ]);

    const tracker = createGitHubIssueTracker({
      repo: TEST_REPO,
      client: fake.client,
    });

    const parent = await tracker.readParentSpec("1");
    expect(parent).toEqual({ id: "1", displayId: "#1", title: "Spec", body: "Parent constraints" });
    expect(await tracker.readParentSpec("999")).toBeNull();

    const comments = await tracker.readComments("2");
    expect(comments).toHaveLength(2);
    expect(comments[0]?.author).toBe("alice");
    expect(comments[1]?.authorIsBot).toBe(true);

    const first = await tracker.setStage("2", "implementing");
    expect(first).toEqual({
      ticketId: "2",
      stage: "implementing",
      changed: true,
      addedLabels: ["factory:implementing"],
      removedLabels: [],
    });

    const mutationCountAfterFirst = fake.mutations.length;
    const second = await tracker.setStage("2", "implementing");
    expect(second.changed).toBe(false);
    expect(fake.mutations.length).toBe(mutationCountAfterFirst);

    const handover = await tracker.postHandover("2", "Blocked on missing fixture.");
    expect(handover.ticketId).toBe("2");
    expect(handover.commentId).toBeDefined();

    const updatedComments = await tracker.readComments("2");
    expect(updatedComments.at(-1)?.body).toBe("Blocked on missing fixture.");
  });
});
