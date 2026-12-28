import { describe, expect, it } from "vitest";
import {
  createGitHubPullRequestPublisher,
  createGitHubReviewCheckReporter,
} from "../src/adapters/github-host.ts";
import { createReadOnlyGitHubIssueTracker } from "../src/adapters/github-issues-tracker.ts";
import { generateDeterministicPrCopy } from "../src/core/pr-copywriter.ts";
import {
  publishApprovedPullRequest,
  reportIndependentReviewCheck,
} from "../src/core/publish-report.ts";
import { assessPullReadiness } from "../src/core/pull-evidence.ts";
import type { ApprovedReviewEvidence, ReviewRecord } from "../src/core/review-verdict.ts";
import { createFakeGitHub, TEST_MAIN_SHA, TEST_REPO } from "./helpers/fake-github.ts";

const HEAD_SHA = "b".repeat(40);
const DRIFTED_BASE_SHA = "c".repeat(40);
const POLICY_DIGEST = "d".repeat(64);

const makeApproval = (): ApprovedReviewEvidence => ({
  repositoryId: TEST_REPO,
  ticketId: "12",
  branch: "factory/issue-12",
  baseBranch: "main",
  baseSha: TEST_MAIN_SHA,
  headSha: HEAD_SHA,
  policyDigest: POLICY_DIGEST,
  reviewerHarness: "codex",
  reviewerModelId: "gpt-5.2-codex",
  reviewerUnderlyingModel: "gpt-5.2-codex",
  implementerHarness: "claude-code",
  implementerModelId: "claude-opus-5-5",
  implementerUnderlyingModel: "claude-opus-5-5",
  distinctReviewerVerified: true,
  approvedRound: 1,
  fixCyclesRun: 0,
  approvedAt: "2026-12-18T00:00:00.000Z",
});

const makeReview = (): ReviewRecord => ({
  status: "approved",
  fixCyclesRun: 0,
  maxFixCycles: 3,
  maxReviewParseRetries: 2,
  remainingFindings: [],
  rounds: [
    {
      round: 1,
      stage: "review",
      baseSha: TEST_MAIN_SHA,
      headSha: HEAD_SHA,
      reviewerHarness: "codex",
      reviewerModelId: "gpt-5.2-codex",
      parseAttempts: 1,
      verdict: {
        verdict: "approve",
        approved: true,
        summary: "Clean implementation.",
        findings: [],
        priorFindings: [],
        outstandingFindings: [],
        accountingIssues: [],
      },
      accountingIssues: [],
      outstandingCount: 0,
    },
  ],
});

const makePrCopy = () =>
  generateDeterministicPrCopy({
    ticket: { id: "12", displayId: "#12", title: "Publish and report over GitHub REST", body: "Spec" },
    branch: "factory/issue-12",
    base: { branch: "main", sha: TEST_MAIN_SHA },
    headSha: HEAD_SHA,
    diff: {
      baseBranch: "main",
      baseSha: TEST_MAIN_SHA,
      headSha: HEAD_SHA,
      diffStat: " src/adapters/github-host.ts | 100 +++++++\n 1 file changed, 100 insertions(+)",
      diff: "",
      changedFiles: ["src/adapters/github-host.ts"],
      commitMessages: ["Add github host", "Test github host"],
    },
    checkCommand: "npm run check",
    check: { status: "passed" },
    review: makeReview(),
    approval: makeApproval(),
  });

describe("GitHub REST Publish and Report adapters", () => {
  it("keeps Publish and Report strictly separated by endpoint/authority and publishes check runs verifiable by pull-evidence", async () => {
    const fake = createFakeGitHub(
      [{ number: 12, title: "Publish and report", labels: ["ready-for-agent", "factory:run"] }],
      {
        branches: { main: TEST_MAIN_SHA, "factory/issue-12": HEAD_SHA },
        checkRunAppSlug: "sandcastle-review-app",
      },
    );

    const publisher = createGitHubPullRequestPublisher({
      repo: TEST_REPO,
      client: fake.client,
    });
    const reporter = createGitHubReviewCheckReporter({
      repo: TEST_REPO,
      client: fake.client,
    });

    const approval = makeApproval();
    const prCopy = makePrCopy();

    // 1. Publish creates PR #1 via PR/branch/compare endpoints ONLY (zero check-run calls).
    const published = await publishApprovedPullRequest({
      publisher,
      repositoryId: TEST_REPO,
      ticketId: "12",
      branch: "factory/issue-12",
      base: { branch: "main", sha: TEST_MAIN_SHA },
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      approval,
      prCopy,
    });
    expect(published.ok).toBe(true);
    if (!published.ok) return;
    expect(published.action).toBe("created");
    expect(published.pull.number).toBe(1);
    expect(fake.mutations.every((m) => !m.url.includes("/check-runs"))).toBe(true);

    // 2. Retry publish idempotently reuses PR #1 without creating a duplicate PR.
    const mutationCountAfterCreate = fake.mutations.length;
    const retryPublish = await publishApprovedPullRequest({
      publisher,
      repositoryId: TEST_REPO,
      ticketId: "12",
      branch: "factory/issue-12",
      base: { branch: "main", sha: TEST_MAIN_SHA },
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      approval,
      prCopy,
    });
    expect(retryPublish.ok).toBe(true);
    if (!retryPublish.ok) return;
    expect(retryPublish.action).toBe("reused");
    expect(retryPublish.pull.number).toBe(1);
    expect(fake.mutations.length).toBe(mutationCountAfterCreate);

    // 3. Report posts the independent review check via POST /check-runs ONLY (zero PR write calls).
    const mutationsBeforeReport = fake.mutations.length;
    const reported = await reportIndependentReviewCheck({
      reporter,
      repositoryId: TEST_REPO,
      prNumber: published.pull.number,
      approval,
      policyDigest: POLICY_DIGEST,
    });
    expect(reported.ok).toBe(true);
    if (!reported.ok) return;
    expect(reported.externalId).toBe(`pr-1:${TEST_MAIN_SHA}`);
    const reportMutations = fake.mutations.slice(mutationsBeforeReport);
    expect(reportMutations).toHaveLength(1);
    expect(reportMutations[0]?.method).toBe("POST");
    expect(reportMutations[0]?.url).toContain("/check-runs");
    expect(reportMutations[0]?.body).toMatchObject({
      name: "factory/independent-review",
      head_sha: HEAD_SHA,
      external_id: `pr-1:${TEST_MAIN_SHA}`,
      status: "completed",
      conclusion: "success",
    });

    // 4. End-to-end verification: GitHub Issues tracker reads the PR + check run and assessPullReadiness approves it!
    // Add one passing CI check on HEAD_SHA so non-review checks are present.
    await fake.client.request("POST", `https://api.github.com/repos/${TEST_REPO}/check-runs`, {
      name: "ci/check",
      head_sha: HEAD_SHA,
      status: "completed",
      conclusion: "success",
    });
    const tracker = createReadOnlyGitHubIssueTracker({ repo: TEST_REPO, get: fake.client.get });
    const snapshot = await tracker.readQueueSnapshot();
    expect(snapshot.pulls.status).toBe("loaded");
    if (snapshot.pulls.status !== "loaded") return;
    const prRecord = snapshot.pulls.value.find((p) => p.number === 1);
    expect(prRecord).toBeDefined();
    if (prRecord === undefined) return;
    expect(
      assessPullReadiness(prRecord, {
        checkName: "factory/independent-review",
        appSlug: "sandcastle-review-app",
      }),
    ).toEqual({ kind: "ready" });
  });

  it("refuses publish on diverged ancestry and refuses report when remote PR base SHA drifted", async () => {
    const divergedFake = createFakeGitHub([], {
      branches: { main: TEST_MAIN_SHA, "factory/issue-12": HEAD_SHA },
      compareStatus: "diverged",
    });
    const divergedPublisher = createGitHubPullRequestPublisher({
      repo: TEST_REPO,
      client: divergedFake.client,
    });
    const divergedRes = await publishApprovedPullRequest({
      publisher: divergedPublisher,
      repositoryId: TEST_REPO,
      ticketId: "12",
      branch: "factory/issue-12",
      base: { branch: "main", sha: TEST_MAIN_SHA },
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      approval: makeApproval(),
      prCopy: makePrCopy(),
    });
    expect(divergedRes).toMatchObject({ ok: false, code: "ancestry-invalid" });
    expect(divergedFake.mutations).toEqual([]);

    // Stale base SHA on remote PR refuses check run reporting.
    const staleFake = createFakeGitHub([], {
      branches: { main: TEST_MAIN_SHA, "factory/issue-12": HEAD_SHA },
      pulls: [{ number: 5, issue: 12, headSha: HEAD_SHA, baseSha: DRIFTED_BASE_SHA }],
    });
    const reporter = createGitHubReviewCheckReporter({ repo: TEST_REPO, client: staleFake.client });
    const staleRes = await reportIndependentReviewCheck({
      reporter,
      repositoryId: TEST_REPO,
      prNumber: 5,
      approval: makeApproval(),
      policyDigest: POLICY_DIGEST,
    });
    expect(staleRes).toMatchObject({ ok: false, code: "pr-base-drift" });
    expect(staleFake.mutations).toEqual([]);
  });
});
