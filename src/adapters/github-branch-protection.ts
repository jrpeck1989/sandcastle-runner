/**
 * Thin read-only GitHub REST adapter for inspecting default branch protection,
 * repository auto-merge policy, and active branch rulesets.
 */
import type {
  BranchProtectionSnapshot,
  BranchRulesetSummary,
  ClassicBranchProtection,
} from "../core/doctor.ts";
import { isRecord } from "../core/primitives.ts";
import { asRecord, GITHUB_API_BASE, stringField, type GitHubGet } from "./github-http.ts";

export interface ReadGitHubBranchProtectionOptions {
  readonly repo: string;
  readonly get: GitHubGet;
  readonly apiBase?: string;
}

const nonEmptyArray = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

const parseClassicProtection = (body: unknown): ClassicBranchProtection | null => {
  if (!isRecord(body)) return null;
  const reviews = isRecord(body.required_pull_request_reviews) ? body.required_pull_request_reviews : null;
  const requiredApprovingReviewCount =
    reviews !== null && typeof reviews.required_approving_review_count === "number"
      ? reviews.required_approving_review_count
      : 0;
  const dismissStaleReviews = reviews?.dismiss_stale_reviews === true;
  const bypass = reviews !== null && isRecord(reviews.bypass_pull_request_allowances) ? reviews.bypass_pull_request_allowances : null;
  const hasBypassAllowances =
    bypass !== null && (nonEmptyArray(bypass.users) || nonEmptyArray(bypass.teams) || nonEmptyArray(bypass.apps));

  const enforceAdmins = isRecord(body.enforce_admins) && body.enforce_admins.enabled === true;
  const allowForcePushes = isRecord(body.allow_force_pushes) && body.allow_force_pushes.enabled === true;
  const allowDeletions = isRecord(body.allow_deletions) && body.allow_deletions.enabled === true;

  return {
    requiredApprovingReviewCount,
    dismissStaleReviews,
    enforceAdmins,
    allowForcePushes,
    allowDeletions,
    hasBypassAllowances,
  };
};

const parseBranchRulesets = (body: unknown): readonly BranchRulesetSummary[] => {
  if (!Array.isArray(body) || body.length === 0) return [];
  let requiredApprovingReviewCount = 0;
  let blocksForcePush = false;
  let blocksDeletion = false;
  let hasBypassActors = false;

  for (const rawRule of body) {
    if (!isRecord(rawRule) || typeof rawRule.type !== "string") continue;
    if (rawRule.type === "pull_request" && isRecord(rawRule.parameters)) {
      const count = rawRule.parameters.required_approving_review_count;
      if (typeof count === "number" && count > requiredApprovingReviewCount) {
        requiredApprovingReviewCount = count;
      }
    } else if (rawRule.type === "non_fast_forward") {
      blocksForcePush = true;
    } else if (rawRule.type === "deletion") {
      blocksDeletion = true;
    }
    if (nonEmptyArray(rawRule.bypass_actors)) {
      hasBypassActors = true;
    }
  }

  return [
    {
      requiredApprovingReviewCount,
      blocksForcePush,
      blocksDeletion,
      hasBypassActors,
    },
  ];
};

const responseErrorMessage = (body: unknown, fallback: string): string => {
  const message = stringField(asRecord(body), "message");
  return message ?? fallback;
};

/**
 * Reads default branch protection, rulesets, and `allow_auto_merge` via the
 * strictly read-only `GitHubGet` transport.
 */
export const readGitHubBranchProtection = async (
  options: ReadGitHubBranchProtectionOptions,
): Promise<BranchProtectionSnapshot> => {
  const apiBase = (options.apiBase ?? GITHUB_API_BASE).replace(/\/+$/, "");
  const repoPath = `${apiBase}/repos/${options.repo}`;

  const repoResp = await options.get(repoPath);
  if (repoResp.status !== 200 || !isRecord(repoResp.body)) {
    return {
      kind: "unreadable",
      repo: options.repo,
      status: repoResp.status,
      message: responseErrorMessage(repoResp.body, `Failed to read repository metadata for ${options.repo}.`),
    };
  }

  const defaultBranch = stringField(repoResp.body, "default_branch");
  if (defaultBranch === null || defaultBranch.trim() === "") {
    return {
      kind: "unreadable",
      repo: options.repo,
      status: 200,
      message: "Repository metadata did not include a default_branch.",
    };
  }
  const allowAutoMerge = repoResp.body.allow_auto_merge === true;

  const encodedBranch = encodeURIComponent(defaultBranch);
  const protectionResp = await options.get(`${repoPath}/branches/${encodedBranch}/protection`);
  const rulesResp = await options.get(`${repoPath}/rules/branches/${encodedBranch}`);

  const classic = protectionResp.status === 200 ? parseClassicProtection(protectionResp.body) : null;
  const rulesets = rulesResp.status === 200 ? parseBranchRulesets(rulesResp.body) : [];

  const protectionForbidden = protectionResp.status !== 200 && protectionResp.status !== 404;
  const rulesForbidden = rulesResp.status !== 200 && rulesResp.status !== 404;

  if (protectionForbidden && (rulesForbidden || rulesets.length === 0)) {
    return {
      kind: "unreadable",
      repo: options.repo,
      status: protectionResp.status,
      defaultBranch,
      allowAutoMerge,
      message: responseErrorMessage(
        protectionResp.body,
        `GitHub returned HTTP ${protectionResp.status} while inspecting branch protection.`,
      ),
    };
  }

  return {
    kind: "checked",
    repo: options.repo,
    defaultBranch,
    allowAutoMerge,
    classic,
    rulesets,
  };
};
