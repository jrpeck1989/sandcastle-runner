/**
 * Pure Publish and Report authority boundaries for approved pull requests and
 * independent review check reporting.
 *
 * Authority separation:
 * - **Publish (`publishApprovedPullRequest`)** operates solely through
 *   `GitHostPublisher` (Contents + Pull Requests + Issues scope; never Checks
 *   write), re-validating approval, ancestry, closing-keyword prohibition,
 *   redaction, and size limits before idempotently creating, updating, or
 *   reusing the matching open PR. Never enables auto-merge.
 * - **Report (`reportIndependentReviewCheck`)** operates solely through
 *   `GitHostCheckReporter` (Checks-write-only + PR read scope), re-validating
 *   the trusted approval against live remote PR identity, exact `baseSha`, and
 *   exact `headSha` before publishing a check run bound via
 *   `external_id: pr-<number>:<baseSha>`.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import { errorMessage } from "./bounded-sandbox.ts";
import type { TicketId } from "./dependency-graph.ts";
import type {
  GitHostCheckReporter,
  GitHostPublisher,
  PublishedPullRequest,
  ReportedCheckRun,
} from "./engine-ports.ts";
import type { BaseRef } from "./issue-branch.ts";
import { DEFAULT_APPROVAL_CHECK_NAME } from "./issue-tracker.ts";
import {
  findClosingKeywords,
  GITHUB_PR_BODY_LIMIT,
  GITHUB_PR_TITLE_LIMIT,
  type GeneratedPrCopy,
} from "./pr-copywriter.ts";
import { refreshRunnerOwnedCopy } from "./pr-copy-refresh.ts";
import { sha256Hex } from "./pinned-skills.ts";
import { isPositiveInteger, shortSha } from "./primitives.ts";
import { redactSecrets } from "./redaction.ts";
import { validateReviewApproval, type ApprovedReviewEvidence } from "./review-verdict.ts";

const SHA_40 = /^[0-9a-f]{40}$/;
const EXTERNAL_ID_RE = /^pr-([1-9]\d*):([0-9a-f]{40})$/;

/**
 * Formats the ADR-0001 review check `external_id` binding an approval check run
 * to the exact PR number and full 40-hex reviewed base commit SHA.
 * Matches `src/core/pull-evidence.ts`.
 */
export const buildReviewCheckExternalId = (prNumber: number, baseSha: string): string => {
  if (!isPositiveInteger(prNumber)) {
    throw new Error(`PR number must be a positive integer, got ${String(prNumber)}`);
  }
  if (!SHA_40.test(baseSha)) {
    throw new Error(`baseSha must be a 40-hex commit SHA, got "${baseSha}"`);
  }
  return `pr-${String(prNumber)}:${baseSha}`;
};

/** Parses a `pr-<number>:<baseSha>` external ID, or returns null if malformed. */
export const parseReviewCheckExternalId = (
  externalId: string,
): { readonly prNumber: number; readonly baseSha: string } | null => {
  const match = EXTERNAL_ID_RE.exec(externalId);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  const prNumber = Number(match[1]);
  if (!isPositiveInteger(prNumber)) return null;
  return { prNumber, baseSha: match[2] };
};

export type PublishRefusalCode =
  | "invalid-approval"
  | "base-drift"
  | "head-mismatch"
  | "policy-mismatch"
  | "ancestry-invalid"
  | "closing-keyword-forbidden"
  | "body-too-large"
  | "title-invalid"
  | "auto-merge-forbidden"
  | "same-branch"
  | "pr-base-mismatch"
  | "pr-head-mismatch"
  | "pr-multiple-open"
  | "remote-branch-missing"
  | "publish-api-error";

export interface ExpectedPullState {
  readonly repositoryId: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly title: string;
  readonly body: string;
}

export type PullRequestPublicationPlan =
  | { readonly action: "create" }
  | { readonly action: "reuse"; readonly pull: PublishedPullRequest }
  | { readonly action: "update"; readonly pull: PublishedPullRequest }
  | { readonly action: "refuse"; readonly code: PublishRefusalCode; readonly detail: string };

const openPullsFor = (
  pulls: readonly PublishedPullRequest[],
  { headBranch, repositoryId }: Pick<ExpectedPullState, "headBranch" | "repositoryId">,
): readonly PublishedPullRequest[] =>
  pulls.filter(
    (pr) =>
      pr.state === "open" &&
      !pr.merged &&
      pr.headRef === headBranch &&
      (pr.headRepo === null || pr.headRepo.toLowerCase() === repositoryId.toLowerCase()),
  );

/**
 * Pure idempotent PR publication planner. Reuses or updates a single exact
 * matching open PR on `(headBranch, baseBranch, baseSha, headSha)` and refuses
 * stale, diverged, or duplicated open PRs fail-closed.
 */
export const planPullRequestPublication = (
  existingPulls: readonly PublishedPullRequest[],
  expected: ExpectedPullState,
): PullRequestPublicationPlan => {
  const matchingOpen = openPullsFor(existingPulls, expected);

  if (matchingOpen.length === 0) {
    return { action: "create" };
  }

  if (matchingOpen.length > 1) {
    const numbers = matchingOpen.map((p) => `#${String(p.number)}`).join(", ");
    return {
      action: "refuse",
      code: "pr-multiple-open",
      detail: `multiple open pull requests already exist for branch "${expected.headBranch}" (${numbers}); resolve duplicates manually`,
    };
  }

  const existing = matchingOpen[0];
  if (existing === undefined) {
    return { action: "create" };
  }

  if (existing.baseRef !== expected.baseBranch || existing.baseSha !== expected.baseSha) {
    return {
      action: "refuse",
      code: "pr-base-mismatch",
      detail: `existing open PR #${String(existing.number)} targets ${existing.baseRef}@${shortSha(existing.baseSha)}, not approved base ${expected.baseBranch}@${shortSha(expected.baseSha)}`,
    };
  }

  if (existing.headSha !== expected.headSha) {
    return {
      action: "refuse",
      code: "pr-head-mismatch",
      detail: `existing open PR #${String(existing.number)} is at head ${shortSha(existing.headSha)}, not approved head ${shortSha(expected.headSha)}`,
    };
  }

  if (!existing.draft && existing.title === expected.title && existing.body === expected.body) {
    return { action: "reuse", pull: existing };
  }

  return { action: "update", pull: existing };
};

export interface PublishApprovedPrInput {
  readonly publisher: GitHostPublisher;
  readonly repositoryId: string;
  readonly ticketId: TicketId;
  readonly branch: string;
  readonly base: BaseRef;
  readonly headSha: string;
  readonly policyDigest?: string;
  readonly approval: ApprovedReviewEvidence;
  readonly prCopy: Pick<GeneratedPrCopy, "title" | "body">;
  /**
   * Keeps the title and description of a PR that is already open, and takes only
   * the runner-owned evidence from `prCopy`. Without an open PR, `prCopy` is used whole.
   */
  readonly keepExistingCopy?: boolean;
  /** Must be true when local git verified ancestry, or verified via `publisher.isAncestor` when omitted. */
  readonly ancestryVerified?: boolean;
  /** Always defaults to false; requesting true is rejected unless explicitly unsupported. */
  readonly autoMerge?: boolean;
  readonly secrets?: readonly string[];
}

export type PublishApprovedPrResult =
  | {
      readonly ok: true;
      readonly action: "created" | "updated" | "reused";
      readonly pull: PublishedPullRequest;
      readonly autoMerge: false;
      /** Copy the PR has now, set when `keepExistingCopy` kept what was there. */
      readonly keptCopy?: Pick<GeneratedPrCopy, "title" | "body" | "bodyDigest">;
    }
  | {
      readonly ok: false;
      readonly code: PublishRefusalCode;
      readonly detail: string;
    };

/**
 * Executes the Publish authority boundary: re-validates approval, ancestry,
 * closing-keyword prohibition, redaction, and body limits, then idempotently
 * creates, updates, or reuses the matching open PR. Never writes checks and
 * never enables auto-merge.
 */
export const publishApprovedPullRequest = async (input: PublishApprovedPrInput): Promise<PublishApprovedPrResult> => {
  if (input.autoMerge === true) {
    return {
      ok: false,
      code: "auto-merge-forbidden",
      detail: "auto-merge is disabled by default; human review and merge are required",
    };
  }

  if (input.base.branch === input.branch) {
    return {
      ok: false,
      code: "same-branch",
      detail: `cannot open a pull request from "${input.branch}" into itself`,
    };
  }

  if (
    input.approval.repositoryId.toLowerCase() !== input.repositoryId.toLowerCase() ||
    input.approval.ticketId !== input.ticketId ||
    input.approval.branch !== input.branch
  ) {
    return {
      ok: false,
      code: "invalid-approval",
      detail: `approved review evidence (${input.approval.repositoryId} ${input.approval.ticketId} ${input.approval.branch}) does not match publish target (${input.repositoryId} ${input.ticketId} ${input.branch})`,
    };
  }

  const approvalCheck = validateReviewApproval(input.approval, {
    baseBranch: input.base.branch,
    baseSha: input.base.sha,
    headSha: input.headSha,
    ...(input.policyDigest === undefined ? {} : { policyDigest: input.policyDigest }),
  });
  if (!approvalCheck.valid) {
    return {
      ok: false,
      code: approvalCheck.reasonCode,
      detail: approvalCheck.detail,
    };
  }

  if (input.ancestryVerified === false) {
    return {
      ok: false,
      code: "ancestry-invalid",
      detail: `refused to publish ${input.branch}@${shortSha(input.headSha)} because ancestry from ${input.base.branch}@${shortSha(input.base.sha)} was not verified`,
    };
  }

  // Re-validate title & body constraints before touching GitHub.
  const secrets = input.secrets ?? [];
  const safeTitle = redactSecrets(input.prCopy.title.trim(), secrets);
  const safeBody = redactSecrets(input.prCopy.body, secrets);

  if (safeTitle === "" || safeTitle.length > GITHUB_PR_TITLE_LIMIT || safeTitle.includes("\n")) {
    return {
      ok: false,
      code: "title-invalid",
      detail: `PR title must be a non-empty single line <= ${String(GITHUB_PR_TITLE_LIMIT)} characters`,
    };
  }
  if (safeBody.length > GITHUB_PR_BODY_LIMIT) {
    return {
      ok: false,
      code: "body-too-large",
      detail: `PR body length ${String(safeBody.length)} exceeds GitHub limit (${String(GITHUB_PR_BODY_LIMIT)})`,
    };
  }
  const titleClosing = findClosingKeywords(safeTitle);
  const bodyClosing = findClosingKeywords(safeBody);
  if (titleClosing.length > 0 || bodyClosing.length > 0) {
    const found = [...titleClosing, ...bodyClosing].map((m) => m.match).join(", ");
    return {
      ok: false,
      code: "closing-keyword-forbidden",
      detail: `generated PR copy contains forbidden automatic issue-closing keyword(s): ${found}`,
    };
  }

  try {
    // Optional remote branch tip & ancestry verification (critical for standalone Publish jobs).
    if (input.publisher.verifyRemoteBranch !== undefined) {
      const remoteHead = await input.publisher.verifyRemoteBranch(input.branch);
      if (remoteHead === null) {
        return {
          ok: false,
          code: "remote-branch-missing",
          detail: `remote branch "${input.branch}" does not exist on the git host`,
        };
      }
      if (remoteHead.sha !== input.headSha) {
        return {
          ok: false,
          code: "head-mismatch",
          detail: `remote branch "${input.branch}" is at ${shortSha(remoteHead.sha)}, not approved head ${shortSha(input.headSha)}`,
        };
      }
      const remoteBase = await input.publisher.verifyRemoteBranch(input.base.branch);
      if (remoteBase !== null && remoteBase.sha !== input.base.sha) {
        return {
          ok: false,
          code: "base-drift",
          detail: `remote base branch "${input.base.branch}" moved to ${shortSha(remoteBase.sha)}, away from approved base ${shortSha(input.base.sha)}`,
        };
      }
    }

    if (input.publisher.isAncestor !== undefined) {
      const okAncestry = await input.publisher.isAncestor(input.base.sha, input.headSha);
      if (!okAncestry) {
        return {
          ok: false,
          code: "ancestry-invalid",
          detail: `remote commit ${shortSha(input.headSha)} is not a clean descendant of approved base ${shortSha(input.base.sha)}`,
        };
      }
    }

    const existingPulls = await input.publisher.findOpenPullRequests(input.branch);
    // Read right before the write, so an edit a person made during the run is kept. The safety checks above
    // cover all the runner adds. Closing keywords in the kept text are a person's own choice and stay as they are.
    const [live] =
      input.keepExistingCopy === true
        ? openPullsFor(existingPulls, { headBranch: input.branch, repositoryId: input.repositoryId })
        : [];
    const title = live?.title ?? safeTitle;
    const body = live === undefined ? safeBody : refreshRunnerOwnedCopy({ liveBody: live.body, runnerBody: safeBody });
    const plan = planPullRequestPublication(existingPulls, {
      repositoryId: input.repositoryId,
      headBranch: input.branch,
      baseBranch: input.base.branch,
      baseSha: input.base.sha,
      headSha: input.headSha,
      title,
      body,
    });
    const keptCopy = live === undefined ? {} : { keptCopy: { title, body, bodyDigest: sha256Hex(body) } };

    if (plan.action === "refuse") {
      return { ok: false, code: plan.code, detail: plan.detail };
    }

    if (plan.action === "reuse") {
      return { ok: true, action: "reused", pull: plan.pull, autoMerge: false, ...keptCopy };
    }

    if (live !== undefined && body.length > GITHUB_PR_BODY_LIMIT) {
      return {
        ok: false,
        code: "body-too-large",
        detail: `the description of PR #${String(live.number)} is too long to add the review evidence (${String(body.length)} characters, limit ${String(GITHUB_PR_BODY_LIMIT)}); shorten it, then hand the ticket back`,
      };
    }

    const pull =
      plan.action === "create"
        ? await input.publisher.createPullRequest({
            title: safeTitle,
            body: safeBody,
            headBranch: input.branch,
            baseBranch: input.base.branch,
            draft: false,
          })
        : await input.publisher.updatePullRequest(plan.pull.number, {
            title,
            body,
          });

    // Post-write SHA verification: catch a concurrent push race during create/update.
    if (pull.baseRef !== input.base.branch || pull.baseSha !== input.base.sha) {
      return {
        ok: false,
        code: "pr-base-mismatch",
        detail: `PR #${String(pull.number)} resolved to base ${pull.baseRef}@${shortSha(pull.baseSha)}, not approved ${input.base.branch}@${shortSha(input.base.sha)}`,
      };
    }
    if (pull.headSha !== input.headSha) {
      return {
        ok: false,
        code: "pr-head-mismatch",
        detail: `PR #${String(pull.number)} resolved to head ${shortSha(pull.headSha)}, not approved ${shortSha(input.headSha)}`,
      };
    }

    return {
      ok: true,
      action: plan.action === "create" ? "created" : "updated",
      pull,
      autoMerge: false,
      ...keptCopy,
    };
  } catch (error) {
    return {
      ok: false,
      code: "publish-api-error",
      detail: errorMessage(error),
    };
  }
};

export type ReportCheckRefusalCode =
  | "invalid-approval"
  | "pr-not-found"
  | "pr-not-open"
  | "pr-is-draft"
  | "pr-repo-mismatch"
  | "pr-branch-mismatch"
  | "pr-base-drift"
  | "pr-head-mismatch"
  | "policy-mismatch"
  | "check-api-error";

export type CheckReportTargetValidation =
  | { readonly valid: true; readonly externalId: string }
  | { readonly valid: false; readonly code: ReportCheckRefusalCode; readonly detail: string };

/**
 * Pure fail-closed validator run by the Report boundary before posting the
 * independent review approval check run. Refuses stale approvals whenever base,
 * head, branch, PR state, draft flag, repo, or policy digest drifted.
 */
export const validateCheckReportTarget = (input: {
  readonly approval: ApprovedReviewEvidence;
  readonly pull: PublishedPullRequest | null;
  readonly prNumber: number;
  readonly repositoryId: string;
  readonly policyDigest?: string;
}): CheckReportTargetValidation => {
  const { approval, pull, prNumber, repositoryId, policyDigest } = input;
  if (!isPositiveInteger(prNumber)) {
    return { valid: false, code: "pr-not-found", detail: `invalid PR number "${String(prNumber)}"` };
  }
  if (approval.repositoryId.toLowerCase() !== repositoryId.toLowerCase()) {
    return {
      valid: false,
      code: "invalid-approval",
      detail: `approved review belongs to "${approval.repositoryId}", not "${repositoryId}"`,
    };
  }
  if (pull === null || pull.number !== prNumber) {
    return { valid: false, code: "pr-not-found", detail: `pull request #${String(prNumber)} was not found` };
  }
  if (pull.state !== "open" || pull.merged) {
    return {
      valid: false,
      code: "pr-not-open",
      detail: `PR #${String(pull.number)} is ${pull.merged ? "already merged" : pull.state}; refusing to post approval check`,
    };
  }
  if (pull.draft) {
    return {
      valid: false,
      code: "pr-is-draft",
      detail: `PR #${String(pull.number)} is a draft; refusing to post independent review approval`,
    };
  }
  if (pull.headRepo !== null && pull.headRepo.toLowerCase() !== repositoryId.toLowerCase()) {
    return {
      valid: false,
      code: "pr-repo-mismatch",
      detail: `PR #${String(pull.number)} head repository "${pull.headRepo}" does not match "${repositoryId}"`,
    };
  }
  if (pull.headRef !== approval.branch) {
    return {
      valid: false,
      code: "pr-branch-mismatch",
      detail: `PR #${String(pull.number)} head branch "${pull.headRef}" does not match approved branch "${approval.branch}"`,
    };
  }
  if (pull.baseRef !== approval.baseBranch || pull.baseSha !== approval.baseSha) {
    return {
      valid: false,
      code: "pr-base-drift",
      detail: `PR #${String(pull.number)} base moved to ${pull.baseRef}@${shortSha(pull.baseSha)}, invalidating approval for ${approval.baseBranch}@${shortSha(approval.baseSha)}`,
    };
  }
  if (pull.headSha !== approval.headSha) {
    return {
      valid: false,
      code: "pr-head-mismatch",
      detail: `PR #${String(pull.number)} head moved to ${shortSha(pull.headSha)}, invalidating approval for ${shortSha(approval.headSha)}`,
    };
  }

  const approvalValid = validateReviewApproval(approval, {
    baseBranch: pull.baseRef,
    baseSha: pull.baseSha,
    headSha: pull.headSha,
    ...(policyDigest === undefined ? {} : { policyDigest }),
  });
  if (!approvalValid.valid) {
    const code: ReportCheckRefusalCode =
      approvalValid.reasonCode === "base-drift"
        ? "pr-base-drift"
        : approvalValid.reasonCode === "head-mismatch"
          ? "pr-head-mismatch"
          : "policy-mismatch";
    return { valid: false, code, detail: approvalValid.detail };
  }

  return { valid: true, externalId: buildReviewCheckExternalId(pull.number, pull.baseSha) };
};

export interface ReportReviewCheckStageInput {
  readonly reporter: GitHostCheckReporter;
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly approval: ApprovedReviewEvidence;
  readonly policyDigest?: string;
  readonly checkName?: string;
  readonly secrets?: readonly string[];
  readonly runUrl?: string;
}

export type ReportReviewCheckStageResult =
  | {
      readonly ok: true;
      readonly checkRun: ReportedCheckRun;
      readonly externalId: string;
      readonly checkName: string;
    }
  | {
      readonly ok: false;
      readonly code: ReportCheckRefusalCode;
      readonly detail: string;
    };

/**
 * Executes the Report authority boundary (checks-write-only + PR read):
 * re-reads live PR state, validates exact `prNumber`, `baseSha`, and `headSha`
 * against the trusted `ApprovedReviewEvidence`, and publishes the independent
 * review check run bound via `external_id: pr-<number>:<baseSha>`.
 */
export const reportIndependentReviewCheck = async (
  input: ReportReviewCheckStageInput,
): Promise<ReportReviewCheckStageResult> => {
  const checkName = input.checkName ?? DEFAULT_APPROVAL_CHECK_NAME;
  const secrets = input.secrets ?? [];

  let pull: PublishedPullRequest | null;
  try {
    pull = await input.reporter.getPullRequest(input.prNumber);
  } catch (error) {
    return {
      ok: false,
      code: "check-api-error",
      detail: `failed to read PR #${String(input.prNumber)} before check reporting: ${errorMessage(error)}`,
    };
  }

  const target = validateCheckReportTarget({
    approval: input.approval,
    pull,
    prNumber: input.prNumber,
    repositoryId: input.repositoryId,
    ...(input.policyDigest === undefined ? {} : { policyDigest: input.policyDigest }),
  });
  if (!target.valid) {
    return { ok: false, code: target.code, detail: target.detail };
  }

  const summaryLines = [
    `Independent review approved PR #${String(input.prNumber)} at \`${shortSha(input.approval.headSha)}\` against \`${input.approval.baseBranch}\` (\`${shortSha(input.approval.baseSha)}\`).`,
    "",
    `- External ID: \`${target.externalId}\``,
    `- Reviewer: \`${input.approval.reviewerHarness}\` / \`${input.approval.reviewerModelId}\` (distinct model verified: ${input.approval.distinctReviewerVerified ? "yes" : "no"})`,
    `- Implementer: \`${input.approval.implementerHarness}\` / \`${input.approval.implementerModelId}\``,
    `- Approved round: ${String(input.approval.approvedRound)} (${String(input.approval.fixCyclesRun)} fix cycle(s))`,
    `- Full base SHA: \`${input.approval.baseSha}\``,
    `- Full head SHA: \`${input.approval.headSha}\``,
    ...(input.runUrl !== undefined && input.runUrl !== "" ? [`- Pipeline run: ${input.runUrl}`] : []),
  ];

  try {
    const checkRun = await input.reporter.reportReviewCheck({
      name: checkName,
      headSha: input.approval.headSha,
      externalId: target.externalId,
      status: "completed",
      conclusion: "success",
      output: {
        title: `Independent review approved (${shortSha(input.approval.headSha)})`,
        summary: redactSecrets(summaryLines.join("\n"), secrets),
      },
    });
    return { ok: true, checkRun, externalId: target.externalId, checkName };
  } catch (error) {
    return {
      ok: false,
      code: "check-api-error",
      detail: `failed to publish check run "${checkName}" on ${shortSha(input.approval.headSha)}: ${errorMessage(error)}`,
    };
  }
};
