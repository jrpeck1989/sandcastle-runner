import { createGitHubIssueTracker } from "../src/adapters/github-issues-tracker.ts";
import { DEFAULT_QUEUE_POLICY } from "../src/core/issue-tracker.ts";
import { runIssueTrackerContractTests } from "./contracts/issue-tracker-contract.ts";
import { createFakeGitHub, TEST_MAIN_SHA, TEST_REPO, type FixtureIssue, type FixturePull } from "./helpers/fake-github.ts";

runIssueTrackerContractTests("github-issues", {
  supportsDirectionMismatch: true,
  supportsPullStacks: true,
  supportsPullRequestLinks: false,
  setup: (seed) => {
    const policy = {
      ...DEFAULT_QUEUE_POLICY,
      ...seed.policy,
      approval: {
        ...DEFAULT_QUEUE_POLICY.approval,
        ...seed.policy?.approval,
      },
    };
    const issues: FixtureIssue[] = seed.tickets.map((t) => ({
      number: Number(t.id),
      title: t.title,
      body: t.body ?? "",
      state: t.state ?? "open",
      labels: t.labels,
      parent: t.parentId === undefined || t.parentId === null ? null : Number(t.parentId),
      subIssues: t.subIssueCount ?? 0,
      blockedBy: (t.blockedBy ?? []).map((id) => Number(id)),
      ...(t.blockingOverride !== undefined ? { blockingOverride: t.blockingOverride.map((id) => Number(id)) } : {}),
      ...(t.comments !== undefined
        ? {
            comments: t.comments.map((c) => ({
              login: c.author,
              type: c.authorIsBot === true ? "Bot" : "User",
              association: c.association ?? "MEMBER",
              body: c.body,
              ...(c.createdAt !== undefined ? { createdAt: c.createdAt } : {}),
            })),
          }
        : {}),
    }));

    const pulls: FixturePull[] = (seed.pulls ?? []).map((p) => {
      const baseSha = p.baseSha ?? TEST_MAIN_SHA;
      return {
        number: p.number,
        issue: Number(p.ticketId),
        headSha: p.headSha,
        baseRef: p.baseRef ?? "main",
        baseSha,
        createdAt: p.createdAt,
        checks: [
          { name: "CI", conclusion: "success" },
          ...(p.approved === true && policy.approval.appSlug !== null
            ? [
                {
                  name: policy.approval.checkName,
                  conclusion: "success",
                  app: policy.approval.appSlug,
                  externalId: `pr-${p.number}:${baseSha}`,
                },
              ]
            : []),
        ],
      };
    });

    const fake = createFakeGitHub(issues, { repo: TEST_REPO, pulls, pageSize: 2 });
    const tracker = createGitHubIssueTracker({
      repo: TEST_REPO,
      client: fake.client,
      policy,
    });

    return {
      tracker,
      mutationCount: () => fake.mutations.length,
      defaultBranchName: "main",
      defaultBranchSha: TEST_MAIN_SHA,
    };
  },
});
