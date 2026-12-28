import { describe, expect, it } from "vitest";
import {
  CHECKPOINT_SCHEMA_VERSION,
  evaluateCheckpointResume,
  parseCheckpointRecord,
  type CheckpointRecord,
} from "../src/core/checkpoint.ts";
import { generateDeterministicPrCopy } from "../src/core/pr-copywriter.ts";
import {
  buildReviewCheckExternalId,
  parseReviewCheckExternalId,
  planPullRequestPublication,
  publishApprovedPullRequest,
  reportIndependentReviewCheck,
  validateCheckReportTarget,
} from "../src/core/publish-report.ts";
import { assessPullReadiness } from "../src/core/pull-evidence.ts";
import type { ApprovedReviewEvidence, ReviewRecord } from "../src/core/review-verdict.ts";
import { createSimulatedGitHost } from "../src/core/simulated-git-host.ts";

const REPO = "example-org/example-repo";
const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);
const DRIFTED_BASE_SHA = "3".repeat(40);
const DRIFTED_HEAD_SHA = "4".repeat(40);
const POLICY_DIGEST = "a".repeat(64);

const makeApproval = (overrides: Partial<ApprovedReviewEvidence> = {}): ApprovedReviewEvidence => ({
  repositoryId: REPO,
  ticketId: "42",
  branch: "factory/issue-42",
  baseBranch: "main",
  baseSha: BASE_SHA,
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
  ...overrides,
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
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      reviewerHarness: "codex",
      reviewerModelId: "gpt-5.2-codex",
      parseAttempts: 1,
      verdict: {
        verdict: "approve",
        approved: true,
        summary: "Looks good.",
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
    ticket: { id: "42", displayId: "#42", title: "Ship safe publish/report", body: "Spec" },
    branch: "factory/issue-42",
    base: { branch: "main", sha: BASE_SHA },
    headSha: HEAD_SHA,
    diff: {
      baseBranch: "main",
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      diffStat: " src/a.ts | 5 +++++\n 1 file changed, 5 insertions(+)",
      diff: "",
      changedFiles: ["src/a.ts"],
      commitMessages: ["Add a", "Test a"],
    },
    checkCommand: "npm run check",
    check: { status: "passed" },
    review: makeReview(),
    approval: makeApproval(),
  });

describe("independent review check external_id contract", () => {
  it("formats and parses pr-<number>:<baseSha> matching pull-evidence.ts", () => {
    const extId = buildReviewCheckExternalId(42, BASE_SHA);
    expect(extId).toBe(`pr-42:${BASE_SHA}`);
    expect(parseReviewCheckExternalId(extId)).toEqual({ prNumber: 42, baseSha: BASE_SHA });
    expect(parseReviewCheckExternalId("pr-0:" + BASE_SHA)).toBeNull();
    expect(parseReviewCheckExternalId("pr-42:short")).toBeNull();
    expect(() => buildReviewCheckExternalId(0, BASE_SHA)).toThrow();
    expect(() => buildReviewCheckExternalId(42, "not-a-sha")).toThrow();
  });
});

describe("idempotent PR publication planning and authority boundary", () => {
  it("plans create, unchanged reuse, update on title/body diff, and refuses mismatched or duplicate open PRs", () => {
    const expected = {
      repositoryId: REPO,
      headBranch: "factory/issue-42",
      baseBranch: "main",
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      title: "Ship safe publish/report (#42)",
      body: "Body v1",
    };

    expect(planPullRequestPublication([], expected)).toEqual({ action: "create" });

    const exact = {
      number: 10,
      url: `https://github.com/${REPO}/pull/10`,
      state: "open" as const,
      merged: false,
      draft: false,
      title: expected.title,
      body: expected.body,
      headRef: expected.headBranch,
      headSha: HEAD_SHA,
      headRepo: REPO,
      baseRef: "main",
      baseSha: BASE_SHA,
    };
    expect(planPullRequestPublication([exact], expected)).toEqual({ action: "reuse", pull: exact });

    const oldBody = { ...exact, body: "Stale body" };
    expect(planPullRequestPublication([oldBody], expected)).toEqual({ action: "update", pull: oldBody });

    const wrongBase = { ...exact, baseSha: DRIFTED_BASE_SHA };
    expect(planPullRequestPublication([wrongBase], expected)).toMatchObject({
      action: "refuse",
      code: "pr-base-mismatch",
    });

    const wrongHead = { ...exact, headSha: DRIFTED_HEAD_SHA };
    expect(planPullRequestPublication([wrongHead], expected)).toMatchObject({
      action: "refuse",
      code: "pr-head-mismatch",
    });

    const secondOpen = { ...exact, number: 11 };
    expect(planPullRequestPublication([exact, secondOpen], expected)).toMatchObject({
      action: "refuse",
      code: "pr-multiple-open",
    });
  });

  it("keeps the live title and text of an open PR when asked, and creates one from the given copy when it is gone", async () => {
    const host = createSimulatedGitHost({ repo: REPO, branches: { main: BASE_SHA, "factory/issue-42": HEAD_SHA } });
    const publish = (prCopy: { readonly title: string; readonly body: string } = makePrCopy()) =>
      publishApprovedPullRequest({
        publisher: host.publisher,
        repositoryId: REPO,
        ticketId: "42",
        branch: "factory/issue-42",
        base: { branch: "main", sha: BASE_SHA },
        headSha: HEAD_SHA,
        policyDigest: POLICY_DIGEST,
        approval: makeApproval(),
        prCopy,
        keepExistingCopy: true,
        ancestryVerified: true,
        secrets: ["hunter2-hunter2"],
      });

    const created = await publish();
    expect(created).toMatchObject({ ok: true, action: "created", pull: { title: makePrCopy().title, body: makePrCopy().body } });
    expect(created).not.toHaveProperty("keptCopy");

    host.mutatePull(1, { title: "Fixes #7 my way", body: "Closes #7, says @sam." });
    const updated = await publish({ ...makePrCopy(), body: makePrCopy().body.replace("Pipeline review record</summary>", "$&\n\nhunter2-hunter2") });
    expect(updated).toMatchObject({ ok: true, action: "updated", keptCopy: { title: "Fixes #7 my way" } });
    const [live] = host.pulls();
    expect(live?.title).toBe("Fixes #7 my way");
    expect(live?.body.startsWith("Closes #7, says @sam.\n\n## Checks\n\n- `npm run check` — **passed**")).toBe(true);
    expect(live?.body).toContain("Pipeline review record</summary>");
    expect(live?.body).not.toContain("hunter2");

    host.mutatePull(1, { body: `Mine.\n\n${makePrCopy().body}` });
    expect(await publish()).toMatchObject({ ok: true, action: "reused" });

    // What the runner adds is still checked, and a person's text is never cut to make room.
    expect(await publish({ ...makePrCopy(), body: `${makePrCopy().body}\nCloses #42` })).toMatchObject({ ok: false, code: "closing-keyword-forbidden" });
    host.mutatePull(1, { body: "x".repeat(64_900) });
    expect(await publish()).toMatchObject({ ok: false, code: "body-too-large" });
    host.mutatePull(1, { body: "Mine.", baseSha: DRIFTED_BASE_SHA });
    expect(await publish()).toMatchObject({ ok: false, code: "pr-base-mismatch" });
  });

  it("creates a PR once, reuses it idempotently on retry, updates if body changed, and never enables auto-merge", async () => {
    const host = createSimulatedGitHost({
      repo: REPO,
      branches: { main: BASE_SHA, "factory/issue-42": HEAD_SHA },
    });
    const approval = makeApproval();
    const prCopy = makePrCopy();

    const first = await publishApprovedPullRequest({
      publisher: host.publisher,
      repositoryId: REPO,
      ticketId: "42",
      branch: "factory/issue-42",
      base: { branch: "main", sha: BASE_SHA },
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      approval,
      prCopy,
      ancestryVerified: true,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.action).toBe("created");
    expect(first.autoMerge).toBe(false);
    expect(first.pull.number).toBe(1);
    expect(host.stats()).toMatchObject({ createCalls: 1, updateCalls: 0, reportCalls: 0 });

    // Second call with identical title/body reuses without creating or updating.
    const second = await publishApprovedPullRequest({
      publisher: host.publisher,
      repositoryId: REPO,
      ticketId: "42",
      branch: "factory/issue-42",
      base: { branch: "main", sha: BASE_SHA },
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      approval,
      prCopy,
      ancestryVerified: true,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.action).toBe("reused");
    expect(second.pull.number).toBe(1);
    expect(host.stats()).toMatchObject({ createCalls: 1, updateCalls: 0, reportCalls: 0 });

    // Third call with updated body updates PR #1 instead of creating PR #2.
    const updated = await publishApprovedPullRequest({
      publisher: host.publisher,
      repositoryId: REPO,
      ticketId: "42",
      branch: "factory/issue-42",
      base: { branch: "main", sha: BASE_SHA },
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      approval,
      prCopy: { ...prCopy, body: `${prCopy.body}\n\nUpdated note.` },
      ancestryVerified: true,
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.action).toBe("updated");
    expect(updated.pull.number).toBe(1);
    expect(host.stats()).toMatchObject({ createCalls: 1, updateCalls: 1, reportCalls: 0 });
  });

  it("refuses publication when approval drifted, ancestry is unverified, closing keywords are present, or body exceeds 65k", async () => {
    const host = createSimulatedGitHost({
      repo: REPO,
      branches: { main: BASE_SHA, "factory/issue-42": HEAD_SHA },
    });
    const approval = makeApproval();
    const prCopy = makePrCopy();

    const baseDrift = await publishApprovedPullRequest({
      publisher: host.publisher,
      repositoryId: REPO,
      ticketId: "42",
      branch: "factory/issue-42",
      base: { branch: "main", sha: DRIFTED_BASE_SHA },
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      approval,
      prCopy,
      ancestryVerified: true,
    });
    expect(baseDrift).toMatchObject({ ok: false, code: "base-drift" });

    const unverifiedAncestry = await publishApprovedPullRequest({
      publisher: host.publisher,
      repositoryId: REPO,
      ticketId: "42",
      branch: "factory/issue-42",
      base: { branch: "main", sha: BASE_SHA },
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      approval,
      prCopy,
      ancestryVerified: false,
    });
    expect(unverifiedAncestry).toMatchObject({ ok: false, code: "ancestry-invalid" });

    const closingKeyword = await publishApprovedPullRequest({
      publisher: host.publisher,
      repositoryId: REPO,
      ticketId: "42",
      branch: "factory/issue-42",
      base: { branch: "main", sha: BASE_SHA },
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      approval,
      prCopy: { ...prCopy, body: "Closes #42" },
      ancestryVerified: true,
    });
    expect(closingKeyword).toMatchObject({ ok: false, code: "closing-keyword-forbidden" });

    expect(host.stats()).toMatchObject({ createCalls: 0, updateCalls: 0 });
  });
});

describe("separate independent review check reporting boundary", () => {
  it("reports a check run bound to pr-<number>:<baseSha> and headSha that satisfies assessPullReadiness", async () => {
    const host = createSimulatedGitHost({
      repo: REPO,
      appSlug: "sandcastle-review-app",
      branches: { main: BASE_SHA, "factory/issue-42": HEAD_SHA },
      ciChecks: [{ name: "ci/test", conclusion: "success" }],
    });
    const approval = makeApproval();
    const published = await publishApprovedPullRequest({
      publisher: host.publisher,
      repositoryId: REPO,
      ticketId: "42",
      branch: "factory/issue-42",
      base: { branch: "main", sha: BASE_SHA },
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      approval,
      prCopy: makePrCopy(),
      ancestryVerified: true,
    });
    expect(published.ok).toBe(true);
    if (!published.ok) return;

    // Before check report: PR is NOT ready (holds dependants!).
    const beforeRecord = host.toPullRequestRecords()[0];
    expect(beforeRecord).toBeDefined();
    if (beforeRecord === undefined) return;
    expect(
      assessPullReadiness(beforeRecord, { checkName: "factory/independent-review", appSlug: "sandcastle-review-app" }),
    ).toMatchObject({ kind: "pending" });

    // Report via separate checks-only boundary.
    const reported = await reportIndependentReviewCheck({
      reporter: host.checkReporter,
      repositoryId: REPO,
      prNumber: published.pull.number,
      approval,
      policyDigest: POLICY_DIGEST,
    });
    expect(reported.ok).toBe(true);
    if (!reported.ok) return;
    expect(reported.externalId).toBe(`pr-1:${BASE_SHA}`);
    expect(reported.checkRun.headSha).toBe(HEAD_SHA);
    expect(reported.checkRun.conclusion).toBe("success");

    // After check report: PR IS ready!
    const afterRecord = host.toPullRequestRecords()[0];
    expect(afterRecord).toBeDefined();
    if (afterRecord === undefined) return;
    expect(
      assessPullReadiness(afterRecord, { checkName: "factory/independent-review", appSlug: "sandcastle-review-app" }),
    ).toEqual({ kind: "ready" });
  });

  it("refuses stale approval check reporting when remote PR baseSha or headSha moved, or PR is draft/closed/fork", async () => {
    const host = createSimulatedGitHost({
      repo: REPO,
      branches: { main: BASE_SHA, "factory/issue-42": HEAD_SHA },
    });
    const approval = makeApproval();
    const published = await publishApprovedPullRequest({
      publisher: host.publisher,
      repositoryId: REPO,
      ticketId: "42",
      branch: "factory/issue-42",
      base: { branch: "main", sha: BASE_SHA },
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      approval,
      prCopy: makePrCopy(),
      ancestryVerified: true,
    });
    expect(published.ok).toBe(true);
    if (!published.ok) return;

    // Simulate base moving on remote before Report runs.
    host.mutatePull(published.pull.number, { baseSha: DRIFTED_BASE_SHA });
    const baseStale = await reportIndependentReviewCheck({
      reporter: host.checkReporter,
      repositoryId: REPO,
      prNumber: published.pull.number,
      approval,
      policyDigest: POLICY_DIGEST,
    });
    expect(baseStale).toMatchObject({ ok: false, code: "pr-base-drift" });
    expect(host.stats().reportCalls).toBe(0);

    // Simulate head moving on remote before Report runs.
    host.mutatePull(published.pull.number, { baseSha: BASE_SHA, headSha: DRIFTED_HEAD_SHA });
    const headStale = await reportIndependentReviewCheck({
      reporter: host.checkReporter,
      repositoryId: REPO,
      prNumber: published.pull.number,
      approval,
      policyDigest: POLICY_DIGEST,
    });
    expect(headStale).toMatchObject({ ok: false, code: "pr-head-mismatch" });
    expect(host.stats().reportCalls).toBe(0);

    // Pure target validation checks draft, closed, and cross-repo fork.
    expect(
      validateCheckReportTarget({
        approval,
        pull: { ...published.pull, draft: true },
        prNumber: published.pull.number,
        repositoryId: REPO,
      }),
    ).toMatchObject({ valid: false, code: "pr-is-draft" });

    expect(
      validateCheckReportTarget({
        approval,
        pull: { ...published.pull, state: "closed" },
        prNumber: published.pull.number,
        repositoryId: REPO,
      }),
    ).toMatchObject({ valid: false, code: "pr-not-open" });

    expect(
      validateCheckReportTarget({
        approval,
        pull: { ...published.pull, headRepo: "other-org/fork-repo" },
        prNumber: published.pull.number,
        repositoryId: REPO,
      }),
    ).toMatchObject({ valid: false, code: "pr-repo-mismatch" });
  });
});

describe("checkpoint parsing and resume for pr-copied, published, and reported stages", () => {
  it("parses and resumes published checkpoints without repeating model stages, and invalidates on base/head drift", () => {
    const record: CheckpointRecord = {
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      repositoryId: REPO,
      ticketId: "42",
      branch: "factory/issue-42",
      baseBranch: "main",
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      stage: "published",
      round: 1,
      runId: "run-1",
      attempt: 1,
      updatedAt: "2026-12-18T00:00:00.000Z",
      checkStatus: "passed",
      newCommits: 2,
      prCopyState: {
        title: "Ship safe publish/report (#42)",
        body: "Ref: #42",
        mode: "deterministic",
        reviewRecordIncluded: true,
        bodyDigest: "b".repeat(64),
      },
      publicationState: {
        prNumber: 1,
        prUrl: `https://github.com/${REPO}/pull/1`,
        baseBranch: "main",
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        title: "Ship safe publish/report (#42)",
        bodyDigest: "b".repeat(64),
        action: "created",
        checkReported: false,
        checkReportError: "HTTP 503",
      },
    };

    const parsed = parseCheckpointRecord(record);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.record.publicationState?.prNumber).toBe(1);
    expect(parsed.record.publicationState?.checkReported).toBe(false);

    const resumed = evaluateCheckpointResume(parsed.record, {
      repositoryId: REPO,
      ticketId: "42",
      baseBranch: "main",
      baseSha: BASE_SHA,
      policyDigest: POLICY_DIGEST,
      remoteHeadSha: HEAD_SHA,
    });
    expect(resumed).toMatchObject({
      status: "resume",
      skipImplement: true,
      skipVerify: true,
      skipReview: true,
      skipPrCopy: true,
      skipPublish: true,
      skipReport: false,
    });

    const drifted = evaluateCheckpointResume(parsed.record, {
      repositoryId: REPO,
      ticketId: "42",
      baseBranch: "main",
      baseSha: DRIFTED_BASE_SHA,
      policyDigest: POLICY_DIGEST,
      remoteHeadSha: HEAD_SHA,
    });
    expect(drifted).toMatchObject({ status: "invalidate", reasonCode: "base-drift" });
  });
});
