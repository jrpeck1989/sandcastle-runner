/**
 * Stateful in-memory GitHub REST API HTTP double for adapter, contract, and CLI
 * tests. Serves paginated responses (`Link: rel="next"`), simulates HTTP errors,
 * dependency count mismatches, direction mismatches, and records every read and
 * write HTTP request separately so tests can assert zero mutations during preview.
 */
import type { GitHubHttpClient, GitHubMutationMethod, GitHubResponse } from "../../src/adapters/github-http.ts";
import type { QueuePolicy } from "../../src/core/issue-tracker.ts";
import type { ContractPullSeed } from "../contracts/issue-tracker-contract.ts";

export const TEST_REPO = "example-org/example-repo";
export const TEST_MAIN_SHA = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
const API = "https://api.github.com";
const repoUrl = (repo: string): string => `${API}/repos/${repo}`;

export interface FixtureComment {
  readonly id?: number;
  readonly login: string;
  readonly type?: "User" | "Bot";
  readonly association?: string;
  readonly body: string;
  readonly createdAt?: string;
}

export interface FixtureIssue {
  readonly number: number;
  readonly title?: string;
  readonly body?: string;
  readonly state?: "open" | "closed";
  readonly labels?: readonly string[];
  readonly parent?: number | null;
  readonly subIssues?: number;
  readonly pullRequest?: boolean;
  /** Same-repo blocker numbers, or `{ repo, number }` for external blockers. */
  readonly blockedBy?: readonly (number | { readonly repo: string; readonly number: number })[];
  /** Optional explicit override of `blocking` list (for testing direction mismatches). */
  readonly blockingOverride?: readonly number[];
  /** Overrides `issue_dependencies_summary.total_blocked_by` to simulate truncated reads. */
  readonly totalBlockedBy?: number;
  readonly totalBlocking?: number;
  /** Makes dependency reads for this issue return this HTTP status. */
  readonly dependencyStatus?: number;
  readonly comments?: readonly FixtureComment[];
}

export interface FixtureCheck {
  readonly id?: number;
  readonly name: string;
  readonly conclusion: string | null;
  readonly app?: string;
  readonly externalId?: string;
  readonly headSha?: string;
}

export interface FixtureReview {
  readonly id: number;
  readonly state: string;
  readonly commit: string;
  readonly login?: string;
  readonly type?: "User" | "Bot";
  readonly association?: string;
  readonly body?: string;
  /** Inline comments submitted as part of this formal review. */
  readonly comments?: readonly { readonly path: string; readonly line?: number | null; readonly body: string }[];
}

export interface FixturePull {
  readonly number: number;
  readonly issue: number;
  readonly branchPrefix?: string;
  readonly title?: string;
  readonly body?: string;
  readonly state?: "open" | "closed";
  readonly merged?: boolean;
  readonly draft?: boolean;
  readonly headSha: string;
  readonly headRepo?: string;
  readonly baseRef?: string;
  readonly baseSha?: string;
  readonly createdAt?: string;
  readonly stack?: { readonly number: number; readonly position: number; readonly size: number };
  readonly reviews?: readonly FixtureReview[];
  readonly checks?: readonly FixtureCheck[];
  readonly status?: { readonly state: string; readonly total: number };
  readonly reviewsStatus?: number;
  readonly checkTotal?: number;
}

export interface FixtureStack {
  readonly number: number;
  readonly createdAt?: string;
  readonly pulls: readonly number[];
}

export interface FakeGitHubOptions {
  readonly repo?: string;
  readonly defaultBranch?: string;
  readonly defaultBranchSha?: string;
  readonly branches?: Readonly<Record<string, string>>;
  readonly compareStatus?: "ahead" | "identical" | "behind" | "diverged";
  readonly checkRunAppSlug?: string;
  readonly checkRunPostStatus?: number;
  readonly pageSize?: number;
  readonly duplicateInListing?: readonly number[];
  readonly external?: readonly { readonly repo: string; readonly number: number; readonly state: "open" | "closed" }[];
  readonly listingStatus?: number;
  readonly pulls?: readonly FixturePull[];
  readonly stacks?: readonly FixtureStack[];
  readonly stacksStatus?: number;
  readonly pullsStatus?: number;
  readonly allowAutoMerge?: boolean | "omit";
  /** Classic branch protection HTTP status (default 200 with strict human-review protection). */
  readonly branchProtectionStatus?: number;
  readonly branchProtectionBody?: unknown;
  readonly branchProtectionHeaders?: Readonly<Record<string, string>>;
  /** Repository rulesets HTTP status (default 200 with `[]`). */
  readonly branchRulesStatus?: number;
  readonly branchRulesBody?: unknown;
  readonly branchRulesHeaders?: Readonly<Record<string, string>>;
  /**
   * Reads live branch tips from a real git remote. As on GitHub, an open pull's
   * `base.sha` is refreshed only when its head moves or its base is changed.
   */
  readonly branchTip?: (branch: string) => string | null;
  /** Check runs reported by CI on every open runner head. */
  readonly ciChecks?: readonly FixtureCheck[];
}

export interface RecordedRequest {
  readonly method: "GET" | GitHubMutationMethod;
  readonly url: string;
  readonly body?: unknown;
}

export interface FakeGitHub {
  readonly repo: string;
  readonly client: GitHubHttpClient;
  readonly requests: readonly RecordedRequest[];
  readonly mutations: readonly RecordedRequest[];
  readonly fetchFn: typeof fetch;
  readonly setBranchSha: (branch: string, sha: string) => void;
  readonly mutatePull: (number: number, patch: { baseSha?: string; headSha?: string; draft?: boolean; state?: "open" | "closed"; title?: string; body?: string }) => void;
  /** Submits a formal review on a pull's current head, as a person would. */
  readonly addReview: (number: number, review: Omit<FixtureReview, "commit"> & { readonly commit?: string }) => void;
  /** Records a CI check run on a pull's current head commit (or an explicit headSha). */
  readonly addCheckRun: (number: number, check: FixtureCheck) => void;
  /** Adds an ordinary (non-review) comment on the pull's conversation. */
  readonly addPullComment: (number: number, login: string, body: string) => void;
  /** Marks a pull as merged by a person. */
  readonly markMerged: (number: number) => void;
  readonly pull: (number: number) => { readonly state: string; readonly merged: boolean; readonly baseRef: string; readonly baseSha: string; readonly headSha: string; readonly body: string };
  readonly labels: (issue: number) => readonly string[];
  readonly removeLabel: (issue: number, label: string) => void;
  readonly closeIssue: (issue: number) => void;
  readonly commentsOn: (issue: number) => readonly string[];
  /** Open and merged members of every stack created through the API, bottom to top. */
  readonly stackMembers: () => readonly { readonly number: number; readonly pulls: readonly number[] }[];
  /** Makes the next request whose URL ends with `suffix` return `status`. */
  readonly failNextMutation: (suffix: string, status: number) => void;
}

interface MutableIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  state: "open" | "closed";
  labels: string[];
  readonly parent: number | null;
  readonly subIssues: number;
  readonly pullRequest: boolean;
  readonly blockedBy: readonly (number | { readonly repo: string; readonly number: number })[];
  readonly blockingOverride?: readonly number[];
  readonly totalBlockedBy?: number;
  readonly totalBlocking?: number;
  readonly dependencyStatus?: number;
  readonly comments: {
    id: number;
    login: string;
    type: "User" | "Bot";
    association: string;
    body: string;
    createdAt: string;
  }[];
}

/** The contract suite's PRs, as this double serves them. */
export const contractPullFixtures = (pulls: readonly ContractPullSeed[] | undefined, policy: QueuePolicy): FixturePull[] =>
  (pulls ?? []).map((p) => {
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

export const createFakeGitHub = (issuesInput: readonly FixtureIssue[], options: FakeGitHubOptions = {}): FakeGitHub => {
  const repo = options.repo ?? TEST_REPO;
  const defaultBranch = options.defaultBranch ?? "main";
  const defaultBranchSha = options.defaultBranchSha ?? TEST_MAIN_SHA;
  const pageSize = options.pageSize ?? 2;
  const requests: RecordedRequest[] = [];
  const mutations: RecordedRequest[] = [];
  let nextCommentId = 1000;

  const issues: MutableIssue[] = issuesInput.map((item) => ({
    number: item.number,
    title: item.title ?? `Issue ${item.number}`,
    body: item.body ?? "",
    state: item.state ?? "open",
    labels: [...(item.labels ?? [])],
    parent: item.parent ?? null,
    subIssues: item.subIssues ?? 0,
    pullRequest: item.pullRequest === true,
    blockedBy: item.blockedBy ?? [],
    ...(item.blockingOverride !== undefined ? { blockingOverride: item.blockingOverride } : {}),
    ...(item.totalBlockedBy !== undefined ? { totalBlockedBy: item.totalBlockedBy } : {}),
    ...(item.totalBlocking !== undefined ? { totalBlocking: item.totalBlocking } : {}),
    ...(item.dependencyStatus !== undefined ? { dependencyStatus: item.dependencyStatus } : {}),
    comments: (item.comments ?? []).map((c, index) => ({
      id: c.id ?? index + 1,
      login: c.login,
      type: c.type ?? "User",
      association: c.association ?? "MEMBER",
      body: c.body,
      createdAt: c.createdAt ?? `2026-12-01T00:00:${String(index + 1).padStart(2, "0")}Z`,
    })),
  }));

  const byNumber = new Map(issues.map((issue) => [issue.number, issue]));

  const stateOf = (targetRepo: string, number: number): "open" | "closed" =>
    targetRepo === repo
      ? (byNumber.get(number)?.state ?? "open")
      : (options.external?.find((e) => e.repo === targetRepo && e.number === number)?.state ?? "open");

  const blockerRefs = (issue: MutableIssue) =>
    issue.blockedBy.map((b) => (typeof b === "number" ? { repo, number: b } : b));

  const dependantsOf = (issue: MutableIssue): readonly { readonly repo: string; readonly number: number }[] => {
    if (issue.blockingOverride !== undefined) {
      return issue.blockingOverride.map((n) => ({ repo, number: n }));
    }
    return issues
      .filter((other) => blockerRefs(other).some((b) => b.repo === repo && b.number === issue.number))
      .map((other) => ({ repo, number: other.number }));
  };

  const summaryRef = (targetRepo: string, number: number) => ({
    number,
    state: stateOf(targetRepo, number),
    repository_url: repoUrl(targetRepo),
    labels: [],
    title: `Issue ${number}`,
  });

  const toGitHubIssue = (issue: MutableIssue) => {
    const blockers = blockerRefs(issue);
    const blocking = dependantsOf(issue);
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: issue.state,
      html_url: `https://github.com/${repo}/issues/${issue.number}`,
      labels: issue.labels.map((name) => ({ name, color: "ffffff" })),
      repository_url: repoUrl(repo),
      parent_issue_url: issue.parent === null ? null : `${repoUrl(repo)}/issues/${issue.parent}`,
      sub_issues_summary: { total: issue.subIssues, completed: 0, percent_completed: 0 },
      issue_dependencies_summary: {
        blocked_by: blockers.filter((b) => stateOf(b.repo, b.number) === "open").length,
        total_blocked_by: issue.totalBlockedBy ?? blockers.length,
        blocking: blocking.filter((d) => stateOf(d.repo, d.number) === "open").length,
        total_blocking: issue.totalBlocking ?? blocking.length,
      },
      ...(issue.pullRequest ? { pull_request: { url: `${repoUrl(repo)}/pulls/${issue.number}` } } : {}),
    };
  };

  const page = (url: URL, items: unknown[]): GitHubResponse => {
    const after = Number(url.searchParams.get("after") ?? "0");
    const slice = items.slice(after, after + pageSize);
    const headers: Record<string, string> = {};
    if (after + pageSize < items.length) {
      const next = new URL(url);
      next.searchParams.set("after", String(after + pageSize));
      headers.link = `<${next.toString()}>; rel="next", <${url.origin}${url.pathname}>; rel="first"`;
    }
    return { status: 200, headers, body: slice };
  };

  const branches = new Map<string, string>([
    [defaultBranch, defaultBranchSha],
    ...Object.entries(options.branches ?? {}),
  ]);
  const checkRunAppSlug = options.checkRunAppSlug ?? "sandcastle-review-app";
  let nextCheckRunId = 5000;

  interface MutablePull {
    readonly number: number;
    readonly issue: number;
    readonly branchPrefix?: string;
    readonly headRefOverride?: string;
    title: string;
    body: string;
    state: "open" | "closed";
    merged: boolean;
    draft: boolean;
    headSha: string;
    headRepo: string;
    baseRef: string;
    baseSha: string;
    createdAt: string;
    readonly stack?: { readonly number: number; readonly position: number; readonly size: number };
    readonly reviews: FixtureReview[];
    readonly checks: FixtureCheck[];
    readonly status?: { readonly state: string; readonly total: number };
    readonly reviewsStatus?: number;
    readonly checkTotal?: number;
  }

  const pulls: MutablePull[] = (options.pulls ?? []).map((p) => ({
    number: p.number,
    issue: p.issue,
    ...(p.branchPrefix !== undefined ? { branchPrefix: p.branchPrefix } : {}),
    title: p.title ?? `PR #${p.number}`,
    body: p.body ?? "",
    state: p.state ?? "open",
    merged: p.merged === true,
    draft: p.draft === true,
    headSha: p.headSha,
    headRepo: p.headRepo ?? repo,
    baseRef: p.baseRef ?? defaultBranch,
    baseSha: p.baseSha ?? defaultBranchSha,
    createdAt: p.createdAt ?? `2026-12-01T00:00:${String(p.number % 60).padStart(2, "0")}Z`,
    ...(p.stack !== undefined ? { stack: p.stack } : {}),
    reviews: [...(p.reviews ?? [])],
    checks: [...(p.checks ?? [])],
    ...(p.status !== undefined ? { status: p.status } : {}),
    ...(p.reviewsStatus !== undefined ? { reviewsStatus: p.reviewsStatus } : {}),
    ...(p.checkTotal !== undefined ? { checkTotal: p.checkTotal } : {}),
  }));
  const pullByNumber = new Map<number, MutablePull>(pulls.map((p) => [p.number, p]));
  let nextPullNumber = Math.max(0, ...pulls.map((p) => p.number)) + 1;
  const extraChecksBySha = new Map<string, FixtureCheck[]>();

  const branchOf = (p: MutablePull): string => p.headRefOverride ?? `${p.branchPrefix ?? "factory/issue-"}${p.issue}`;
  const liveTip = (branch: string): string | undefined => options.branchTip?.(branch) ?? branches.get(branch);
  /** Mirrors GitHub's synchronize behaviour for pulls backed by a real git remote. */
  const synchronise = (p: MutablePull): void => {
    if (options.branchTip === undefined || p.state !== "open") return;
    const head = liveTip(branchOf(p));
    if (head === undefined || head === p.headSha) return;
    p.headSha = head;
    p.baseSha = liveTip(p.baseRef) ?? p.baseSha;
  };
  const registered: { readonly number: number; readonly createdAt: string; readonly pulls: number[] }[] = [];
  const registeredStackOf = (pullNumber: number) => registered.find((stack) => stack.pulls.includes(pullNumber));
  const stackRefOf = (p: MutablePull): { readonly number: number; readonly position: number; readonly size: number } | undefined => {
    if (p.stack !== undefined) return p.stack;
    const stack = registeredStackOf(p.number);
    return stack === undefined
      ? undefined
      : { number: stack.number, position: stack.pulls.indexOf(p.number) + 1, size: stack.pulls.length };
  };
  const pendingFailures: { readonly suffix: string; readonly status: number }[] = [];

  const pullJson = (p: MutablePull) => ({
    number: p.number,
    html_url: `https://github.com/${repo}/pull/${p.number}`,
    title: p.title,
    body: p.body,
    state: p.state,
    draft: p.draft,
    merged_at: p.merged ? "2026-12-02T00:00:00Z" : null,
    created_at: p.createdAt,
    user: { login: "runner-app[bot]", type: "Bot" },
    head: { ref: branchOf(p), sha: p.headSha, repo: { full_name: p.headRepo } },
    base: { ref: p.baseRef, sha: p.baseSha },
    ...(stackRefOf(p) === undefined
      ? {}
      : { stack: { id: 9000 + (stackRefOf(p)?.number ?? 0), ...stackRefOf(p), base: { ref: defaultBranch, sha: defaultBranchSha } } }),
  });

  const stackJson = (stack: { readonly number: number; readonly createdAt: string; readonly pulls: readonly number[] }) => ({
    id: 9000 + stack.number,
    number: stack.number,
    base: { ref: defaultBranch },
    open: stack.pulls.some((n) => pullByNumber.get(n)?.state === "open"),
    created_at: stack.createdAt,
    pull_requests: stack.pulls
      .map((n) => pullByNumber.get(n))
      .filter((p): p is MutablePull => p !== undefined)
      .map((p) => ({
        number: p.number,
        state: p.state,
        draft: p.draft,
        merged_at: p.merged ? "2026-12-02T00:00:00Z" : null,
        head: { ref: branchOf(p), sha: p.headSha },
      })),
  });
  const pullForSha = (headSha: string): MutablePull | undefined => pulls.find((p) => p.headSha === headSha);

  const routeGet = (target: string): GitHubResponse => {
    requests.push({ method: "GET", url: target });
    for (const p of pulls) synchronise(p);
    const url = new URL(target);
    const prefix = `/repos/${repo}`;
    if (url.origin !== API || (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`))) {
      return { status: 404, headers: {}, body: { message: "Not Found" } };
    }
    const path = url.pathname.slice(prefix.length);

    if (path === "") {
      return {
        status: 200,
        headers: {},
        body: {
          full_name: repo,
          default_branch: defaultBranch,
          ...(options.allowAutoMerge === "omit" ? {} : { allow_auto_merge: options.allowAutoMerge ?? false }),
        },
      };
    }
    const protectionMatch = /^\/branches\/([^/]+)\/protection$/.exec(path);
    if (protectionMatch !== null) {
      const status = options.branchProtectionStatus ?? 200;
      const body =
        options.branchProtectionBody !== undefined
          ? options.branchProtectionBody
          : status === 200
            ? {
                required_pull_request_reviews: {
                  required_approving_review_count: 1,
                  dismiss_stale_reviews: true,
                  bypass_pull_request_allowances: { users: [], teams: [], apps: [] },
                },
                enforce_admins: { enabled: true },
                allow_force_pushes: { enabled: false },
                allow_deletions: { enabled: false },
              }
            : {
                message:
                  status === 403
                    ? "Upgrade to GitHub Pro or make this repository public to enable this feature"
                    : "Branch not protected",
              };
      const headers: { link?: string; rateLimitRemaining?: string; retryAfter?: string } = {};
      if (options.branchProtectionHeaders?.["x-ratelimit-remaining"] !== undefined) {
        headers.rateLimitRemaining = options.branchProtectionHeaders["x-ratelimit-remaining"];
      }
      if (options.branchProtectionHeaders?.["retry-after"] !== undefined) {
        headers.retryAfter = options.branchProtectionHeaders["retry-after"];
      }
      return { status, headers, body };
    }
    const rulesMatch = /^\/rules\/branches\/([^/]+)$/.exec(path);
    if (rulesMatch !== null) {
      const status = options.branchRulesStatus ?? 200;
      const body =
        options.branchRulesBody !== undefined
          ? options.branchRulesBody
          : status === 200
            ? []
            : { message: "Resource not accessible by integration" };
      const headers: { link?: string; rateLimitRemaining?: string; retryAfter?: string } = {};
      if (options.branchRulesHeaders?.["x-ratelimit-remaining"] !== undefined) {
        headers.rateLimitRemaining = options.branchRulesHeaders["x-ratelimit-remaining"];
      }
      if (options.branchRulesHeaders?.["retry-after"] !== undefined) {
        headers.retryAfter = options.branchRulesHeaders["retry-after"];
      }
      return { status, headers, body };
    }
    const branchMatch = /^\/branches\/(.+)$/.exec(path);
    if (branchMatch !== null) {
      const branchName = decodeURIComponent(branchMatch[1] ?? "");
      const sha = liveTip(branchName);
      if (sha === undefined) return { status: 404, headers: {}, body: { message: "Branch not found" } };
      return { status: 200, headers: {}, body: { name: branchName, commit: { sha } } };
    }
    const compareMatch = /^\/compare\/([^.]+)\.\.\.(.+)$/.exec(path);
    if (compareMatch !== null) {
      const baseRef = decodeURIComponent(compareMatch[1] ?? "");
      const headRef = decodeURIComponent(compareMatch[2] ?? "");
      const status = baseRef === headRef ? "identical" : (options.compareStatus ?? "ahead");
      return { status: 200, headers: {}, body: { status } };
    }
    if (path === "/issues") {
      if (options.listingStatus !== undefined) {
        return { status: options.listingStatus, headers: {}, body: { message: "Bad credentials" } };
      }
      const extras = (options.duplicateInListing ?? [])
        .map((n) => byNumber.get(n))
        .filter((item): item is MutableIssue => item !== undefined);
      return page(url, [...issues, ...extras].map(toGitHubIssue));
    }

    const single = /^\/issues\/(\d+)$/.exec(path);
    if (single !== null) {
      const issue = byNumber.get(Number(single[1]));
      return issue === undefined
        ? { status: 404, headers: {}, body: { message: "Not Found" } }
        : { status: 200, headers: {}, body: toGitHubIssue(issue) };
    }

    const commentsMatch = /^\/issues\/(\d+)\/comments$/.exec(path);
    if (commentsMatch !== null) {
      const issue = byNumber.get(Number(commentsMatch[1]));
      const onPull = pullComments.filter((c) => c.number === Number(commentsMatch[1]));
      if (onPull.length > 0) {
        return page(
          url,
          onPull.map((c, index) => ({ id: index + 1, body: c.body, author_association: "MEMBER", user: { login: c.login, type: "User" } })),
        );
      }
      if (issue === undefined) return { status: 404, headers: {}, body: { message: "Not Found" } };
      return page(
        url,
        issue.comments.map((c) => ({
          id: c.id,
          body: c.body,
          created_at: c.createdAt,
          author_association: c.association,
          user: { login: c.login, type: c.type },
        })),
      );
    }

    const depsMatch = /^\/issues\/(\d+)\/dependencies\/(blocked_by|blocking)$/.exec(path);
    if (depsMatch !== null) {
      const issue = byNumber.get(Number(depsMatch[1]));
      if (issue === undefined) return { status: 404, headers: {}, body: { message: "Not Found" } };
      if (issue.dependencyStatus !== undefined) {
        return { status: issue.dependencyStatus, headers: {}, body: { message: "Forbidden" } };
      }
      const items =
        depsMatch[2] === "blocked_by"
          ? blockerRefs(issue).map((b) => summaryRef(b.repo, b.number))
          : dependantsOf(issue).map((d) => summaryRef(d.repo, d.number));
      return page(url, items);
    }

    if (path === "/pulls") {
      if (options.pullsStatus !== undefined) return { status: options.pullsStatus, headers: {}, body: { message: "Forbidden" } };
      const stateFilter = url.searchParams.get("state");
      const headFilter = url.searchParams.get("head");
      const filtered = pulls.filter((p) => {
        if (stateFilter !== null && stateFilter !== "all" && p.state !== stateFilter) return false;
        if (headFilter !== null) {
          const expectedRef = headFilter.includes(":") ? headFilter.slice(headFilter.indexOf(":") + 1) : headFilter;
          if (branchOf(p) !== expectedRef) return false;
        }
        return true;
      });
      return page(url, filtered.map(pullJson));
    }

    const singlePullMatch = /^\/pulls\/(\d+)$/.exec(path);
    if (singlePullMatch !== null) {
      const p = pullByNumber.get(Number(singlePullMatch[1]));
      return p === undefined
        ? { status: 404, headers: {}, body: { message: "Not Found" } }
        : { status: 200, headers: {}, body: pullJson(p) };
    }

    if (path === "/stacks") {
      if (options.stacksStatus !== undefined) return { status: options.stacksStatus, headers: {}, body: { message: "Not Found" } };
      const stackRows = [
        ...(options.stacks ?? []).map((stack) => ({ ...stack, createdAt: stack.createdAt ?? "2026-12-01T00:00:00Z" })),
        ...registered,
      ].map(stackJson);
      return page(url, stackRows);
    }

    const reviewsMatch = /^\/pulls\/(\d+)\/reviews$/.exec(path);
    if (reviewsMatch !== null) {
      const p = pullByNumber.get(Number(reviewsMatch[1]));
      if (p === undefined) return { status: 404, headers: {}, body: { message: "Not Found" } };
      if (p.reviewsStatus !== undefined) return { status: p.reviewsStatus, headers: {}, body: { message: "Forbidden" } };
      return page(
        url,
        p.reviews.map((r) => ({
          id: r.id,
          state: r.state,
          commit_id: r.commit,
          user: { login: r.login ?? "maintainer", type: r.type ?? "User" },
          author_association: r.association ?? "MEMBER",
        })),
      );
    }

    const reviewMatch = /^\/pulls\/(\d+)\/reviews\/(\d+)(\/comments)?$/.exec(path);
    if (reviewMatch !== null) {
      const review = pullByNumber.get(Number(reviewMatch[1]))?.reviews.find((r) => r.id === Number(reviewMatch[2]));
      if (review === undefined) return { status: 404, headers: {}, body: { message: "Not Found" } };
      if (reviewMatch[3] === undefined) {
        return { status: 200, headers: {}, body: { id: review.id, state: review.state, body: review.body ?? "" } };
      }
      return page(
        url,
        (review.comments ?? []).map((c, index) => ({ id: index + 1, path: c.path, line: c.line ?? null, body: c.body })),
      );
    }

    const checksMatch = /^\/commits\/([0-9a-f]+)\/check-runs$/.exec(path);
    if (checksMatch !== null) {
      const sha = checksMatch[1] ?? "";
      const p = pullForSha(sha);
      const combined = [...(p?.checks ?? []), ...(p === undefined ? [] : (options.ciChecks ?? [])), ...(extraChecksBySha.get(sha) ?? [])];
      const runs = combined.map((c, index) => ({
        id: c.id ?? index + 1,
        name: c.name,
        external_id: c.externalId ?? null,
        head_sha: c.headSha ?? sha,
        status: c.conclusion === null ? "in_progress" : "completed",
        conclusion: c.conclusion,
        app: { slug: c.app ?? "github-actions" },
      }));
      const response = page(url, runs);
      return { ...response, body: { total_count: p?.checkTotal ?? runs.length, check_runs: response.body } };
    }

    const statusMatch = /^\/commits\/([0-9a-f]+)\/status$/.exec(path);
    if (statusMatch !== null) {
      const sha = statusMatch[1] ?? "";
      const s = pullForSha(sha)?.status ?? { state: "pending", total: 0 };
      return { status: 200, headers: {}, body: { state: s.state, total_count: s.total, statuses: [] } };
    }

    return { status: 404, headers: {}, body: { message: "Not Found" } };
  };

  const routeMutation = (method: GitHubMutationMethod, target: string, body?: unknown): GitHubResponse => {
    const rec: RecordedRequest = { method, url: target, ...(body !== undefined ? { body } : {}) };
    requests.push(rec);
    mutations.push(rec);
    const url = new URL(target);
    const prefix = `/repos/${repo}`;
    if (url.origin !== API || !url.pathname.startsWith(`${prefix}/`)) {
      return { status: 404, headers: {}, body: { message: "Not Found" } };
    }
    const path = url.pathname.slice(prefix.length);
    const failureIndex = pendingFailures.findIndex((failure) => path.endsWith(failure.suffix));
    if (failureIndex >= 0) {
      const [failure] = pendingFailures.splice(failureIndex, 1);
      return { status: failure?.status ?? 500, headers: {}, body: { message: "Simulated failure" } };
    }

    const addLabels = /^\/issues\/(\d+)\/labels$/.exec(path);
    if (method === "POST" && addLabels !== null) {
      const issue = byNumber.get(Number(addLabels[1]));
      if (issue === undefined) return { status: 404, headers: {}, body: { message: "Not Found" } };
      const labels =
        typeof body === "object" && body !== null && "labels" in body && Array.isArray(body.labels)
          ? body.labels.filter((l): l is string => typeof l === "string")
          : [];
      for (const label of labels) {
        if (!issue.labels.includes(label)) issue.labels.push(label);
      }
      return { status: 200, headers: {}, body: issue.labels.map((name) => ({ name })) };
    }

    const deleteLabel = /^\/issues\/(\d+)\/labels\/(.+)$/.exec(path);
    if (method === "DELETE" && deleteLabel !== null) {
      const issue = byNumber.get(Number(deleteLabel[1]));
      if (issue === undefined) return { status: 404, headers: {}, body: { message: "Not Found" } };
      const targetLabel = decodeURIComponent(deleteLabel[2] ?? "");
      if (!issue.labels.includes(targetLabel)) {
        return { status: 404, headers: {}, body: { message: "Label does not exist" } };
      }
      issue.labels = issue.labels.filter((label) => label !== targetLabel);
      return { status: 200, headers: {}, body: issue.labels.map((name) => ({ name })) };
    }

    const postComment = /^\/issues\/(\d+)\/comments$/.exec(path);
    if (method === "POST" && postComment !== null) {
      const issue = byNumber.get(Number(postComment[1]));
      if (issue === undefined) return { status: 404, headers: {}, body: { message: "Not Found" } };
      const commentBody =
        typeof body === "object" && body !== null && "body" in body && typeof body.body === "string" ? body.body : "";
      nextCommentId += 1;
      const id = nextCommentId;
      const createdAt = `2026-12-01T01:00:${String(id % 60).padStart(2, "0")}Z`;
      issue.comments.push({
        id,
        login: "runner-app[bot]",
        type: "Bot",
        association: "NONE",
        body: commentBody,
        createdAt,
      });
      return {
        status: 201,
        headers: {},
        body: {
          id,
          html_url: `https://github.com/${repo}/issues/${issue.number}#issuecomment-${id}`,
          body: commentBody,
          created_at: createdAt,
        },
      };
    }

    if (method === "POST" && path === "/pulls") {
      const rec = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
      const title = typeof rec.title === "string" ? rec.title : "";
      const prBody = typeof rec.body === "string" ? rec.body : "";
      const head = typeof rec.head === "string" ? rec.head : "";
      const base = typeof rec.base === "string" ? rec.base : defaultBranch;
      const draft = rec.draft === true;
      const number = nextPullNumber;
      nextPullNumber += 1;
      const issueMatch = /(\d+)$/.exec(head);
      const created: MutablePull = {
        number,
        issue: issueMatch !== null ? Number(issueMatch[1]) : number,
        headRefOverride: head,
        title,
        body: prBody,
        state: "open",
        merged: false,
        draft,
        headSha: liveTip(head) ?? "",
        headRepo: repo,
        baseRef: base,
        baseSha: liveTip(base) ?? defaultBranchSha,
        createdAt: `2026-12-18T00:00:${String(number % 60).padStart(2, "0")}Z`,
        reviews: [],
        checks: [],
      };
      pulls.push(created);
      pullByNumber.set(number, created);
      return { status: 201, headers: {}, body: pullJson(created) };
    }

    const patchPull = /^\/pulls\/(\d+)$/.exec(path);
    if (method === "PATCH" && patchPull !== null) {
      const p = pullByNumber.get(Number(patchPull[1]));
      if (p === undefined) return { status: 404, headers: {}, body: { message: "Not Found" } };
      const rec = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
      if (typeof rec.title === "string") p.title = rec.title;
      if (typeof rec.body === "string") p.body = rec.body;
      if (typeof rec.base === "string") {
        p.baseRef = rec.base;
        p.baseSha = liveTip(rec.base) ?? p.baseSha;
      }
      return { status: 200, headers: {}, body: pullJson(p) };
    }

    // Mirrors the documented validation of https://docs.github.com/rest/pulls/stacks.
    const stackAdd = /^\/stacks\/(\d+)\/add$/.exec(path);
    if (method === "POST" && (path === "/stacks" || stackAdd !== null)) {
      const invalid: GitHubResponse = { status: 422, headers: {}, body: { message: "Validation failed" } };
      const numbers =
        typeof body === "object" && body !== null && "pull_requests" in body && Array.isArray(body.pull_requests)
          ? body.pull_requests.filter((n): n is number => typeof n === "number")
          : [];
      const target = stackAdd === null ? undefined : registered.find((stack) => stack.number === Number(stackAdd[1]));
      if (stackAdd !== null && target === undefined) return { status: 404, headers: {}, body: { message: "Not Found" } };
      if (numbers.length < (target === undefined ? 2 : 1)) return invalid;
      let below = target?.pulls.at(-1);
      for (const number of numbers) {
        const p = pullByNumber.get(number);
        const parent = below === undefined ? undefined : pullByNumber.get(below);
        if (p === undefined || p.state !== "open" || registeredStackOf(number) !== undefined) return invalid;
        if (parent !== undefined && p.baseRef !== branchOf(parent)) return invalid;
        below = number;
      }
      if (target !== undefined) {
        target.pulls.push(...numbers);
        return { status: 200, headers: {}, body: stackJson(target) };
      }
      const created = {
        number: registered.length + 1,
        createdAt: `2026-12-18T00:00:${String(registered.length).padStart(2, "0")}Z`,
        pulls: numbers,
      };
      registered.push(created);
      return { status: 201, headers: {}, body: stackJson(created) };
    }

    if (method === "POST" && path === "/check-runs") {
      if (options.checkRunPostStatus !== undefined) {
        return { status: options.checkRunPostStatus, headers: {}, body: { message: "Check run error" } };
      }
      const rec = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
      const name = typeof rec.name === "string" ? rec.name : "";
      const headSha = typeof rec.head_sha === "string" ? rec.head_sha : "";
      const externalId = typeof rec.external_id === "string" ? rec.external_id : null;
      const status = typeof rec.status === "string" ? rec.status : "completed";
      const conclusion = typeof rec.conclusion === "string" ? rec.conclusion : null;
      const id = nextCheckRunId;
      nextCheckRunId += 1;
      const list = extraChecksBySha.get(headSha) ?? [];
      list.push({
        id,
        name,
        conclusion,
        app: checkRunAppSlug,
        ...(externalId !== null ? { externalId } : {}),
        headSha,
      });
      extraChecksBySha.set(headSha, list);
      return {
        status: 201,
        headers: {},
        body: {
          id,
          name,
          head_sha: headSha,
          external_id: externalId,
          status,
          conclusion,
          html_url: `https://github.com/${repo}/runs/${id}`,
          app: { slug: checkRunAppSlug },
        },
      };
    }

    return { status: 404, headers: {}, body: { message: "Not Found" } };
  };

  const pullComments: { readonly number: number; readonly login: string; readonly body: string }[] = [];
  const mustFindPull = (number: number): MutablePull => {
    for (const p of pulls) synchronise(p);
    const p = pullByNumber.get(number);
    if (p === undefined) throw new Error(`PR #${number} not found in fake GitHub`);
    return p;
  };
  const mustFindIssue = (number: number): MutableIssue => {
    const issue = byNumber.get(number);
    if (issue === undefined) throw new Error(`Issue #${number} not found in fake GitHub`);
    return issue;
  };

  const client: GitHubHttpClient = {
    get: (url) => Promise.resolve(routeGet(url)),
    request: (method, url, body) => Promise.resolve(routeMutation(method, url, body)),
  };

  const fetchFn: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const response =
      method === "GET"
        ? routeGet(url)
        : routeMutation(
            method as GitHubMutationMethod,
            url,
            typeof init?.body === "string" && init.body !== "" ? (JSON.parse(init.body) as unknown) : undefined,
          );
    const headers = new Headers();
    if (response.headers.link !== undefined) headers.set("link", response.headers.link);
    if (response.headers.rateLimitRemaining !== undefined) {
      headers.set("x-ratelimit-remaining", response.headers.rateLimitRemaining);
    }
    if (response.headers.retryAfter !== undefined) {
      headers.set("retry-after", response.headers.retryAfter);
    }
    return Promise.resolve(
      new Response(response.body === null ? "" : JSON.stringify(response.body), {
        status: response.status,
        headers,
      }),
    );
  };

  return {
    repo,
    client,
    requests,
    mutations,
    fetchFn,
    setBranchSha: (branch, sha) => {
      branches.set(branch, sha);
    },
    mutatePull: (number, patch) => {
      const p = pullByNumber.get(number);
      if (p === undefined) throw new Error(`PR #${number} not found in fake GitHub`);
      if (patch.baseSha !== undefined) p.baseSha = patch.baseSha;
      if (patch.headSha !== undefined) p.headSha = patch.headSha;
      if (patch.draft !== undefined) p.draft = patch.draft;
      if (patch.state !== undefined) p.state = patch.state;
      if (patch.title !== undefined) p.title = patch.title;
      if (patch.body !== undefined) p.body = patch.body;
    },
    addReview: (number, review) => {
      const p = mustFindPull(number);
      p.reviews.push({ ...review, commit: review.commit ?? p.headSha });
    },
    addCheckRun: (number, check) => {
      const p = mustFindPull(number);
      const sha = check.headSha ?? p.headSha;
      const list = extraChecksBySha.get(sha) ?? [];
      list.push({ ...check, headSha: sha });
      extraChecksBySha.set(sha, list);
    },
    addPullComment: (number, login, body) => {
      pullComments.push({ number, login, body });
    },
    markMerged: (number) => {
      const p = mustFindPull(number);
      p.state = "closed";
      p.merged = true;
    },
    pull: (number) => {
      const p = mustFindPull(number);
      return { state: p.state, merged: p.merged, baseRef: p.baseRef, baseSha: p.baseSha, headSha: p.headSha, body: p.body };
    },
    labels: (issue) => mustFindIssue(issue).labels,
    removeLabel: (issue, label) => {
      const found = mustFindIssue(issue);
      found.labels = found.labels.filter((existing) => existing !== label);
    },
    closeIssue: (issue) => {
      mustFindIssue(issue).state = "closed";
    },
    commentsOn: (issue) => mustFindIssue(issue).comments.map((comment) => comment.body),
    stackMembers: () => registered.map((stack) => ({ number: stack.number, pulls: [...stack.pulls] })),
    failNextMutation: (suffix, status) => {
      pendingFailures.push({ suffix, status });
    },
  };
};
