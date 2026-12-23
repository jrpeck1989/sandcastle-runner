/**
 * GitHub Issues implementation of the `IssueTracker` port.
 *
 * Provides both a strictly read-only instance (`createReadOnlyGitHubIssueTracker`)
 * backed solely by `GitHubGet` for `preview`, and a full read-write instance
 * (`createGitHubIssueTracker`) supporting idempotent stage label transitions
 * and handover comment posting.
 *
 * Contains zero hardcoded repository slugs or issue numbers.
 */
import type { DependencyList, TicketDependencyRef, TicketId, TicketState } from "../core/dependency-graph.ts";
import {
  DEFAULT_QUEUE_POLICY,
  planStageLabelTransition,
  trackedLabelsOf,
  type ExplicitTicketLookup,
  type HandoverPostResult,
  type IssueTracker,
  type ParentSpec,
  type PullRequestLinkResult,
  type QueuePolicy,
  type QueueSnapshot,
  type ReadOnlyIssueTracker,
  type ReadQueueSnapshotOptions,
  type StageTransitionResult,
  type TicketComment,
  type TicketStage,
  type TrackedTicket,
} from "../core/issue-tracker.ts";
import { isRecord } from "../core/primitives.ts";
import {
  loaded,
  missing,
  ticketIdOfBranch,
  type CheckRun,
  type CombinedStatus,
  type Evidence,
  type NativeStack,
  type PullRequestRecord,
  type PullReview,
  type StackMember,
} from "../core/pull-evidence.ts";
import { parseRepositorySlug } from "../core/queue-preview.ts";
import {
  asRecord,
  GITHUB_API_BASE,
  GITHUB_PER_PAGE,
  HttpError,
  numberField,
  readAllPages,
  readOne,
  reasonFor,
  stringField,
  type GitHubGet,
  type GitHubHttpClient,
} from "./github-http.ts";

interface RawGitHubIssue {
  readonly number: number;
  readonly title: string;
  readonly state: TicketState;
  readonly labels: string[];
  readonly parent: number | null;
  readonly subIssues: number;
  readonly body: string;
  readonly url: string | null;
  readonly totalBlockedBy: number | null;
  readonly totalBlocking: number | null;
  readonly isPullRequest: boolean;
}

const parseGitHubIssueNumber = (ticketId: TicketId): number => {
  const match = /^#?([1-9]\d{0,8})$/.exec(ticketId.trim());
  if (match?.[1] === undefined) {
    throw new Error(`GitHub issue number must be a positive integer, got "${ticketId}"`);
  }
  return Number(match[1]);
};

const repoOfUrl = (repositoryUrl: unknown, apiBase: string): string | null => {
  const prefix = `${apiBase}/repos/`;
  return typeof repositoryUrl === "string" && repositoryUrl.startsWith(prefix)
    ? repositoryUrl.slice(prefix.length).toLowerCase()
    : null;
};

const parseRawIssue = (value: unknown): RawGitHubIssue => {
  if (!isRecord(value) || typeof value.number !== "number") {
    throw new Error("GitHub returned an issue without a number");
  }
  const labels = Array.isArray(value.labels)
    ? value.labels
        .map((label) => (isRecord(label) && typeof label.name === "string" ? label.name : typeof label === "string" ? label : ""))
        .filter((label) => label !== "")
    : [];
  const parentMatch = typeof value.parent_issue_url === "string" ? /\/issues\/(\d+)$/.exec(value.parent_issue_url) : null;
  const subs = isRecord(value.sub_issues_summary) ? numberField(value.sub_issues_summary, "total") : null;
  const deps = isRecord(value.issue_dependencies_summary) ? value.issue_dependencies_summary : null;
  return {
    number: value.number,
    title: typeof value.title === "string" ? value.title : "",
    state: value.state === "closed" ? "closed" : "open",
    labels,
    parent: parentMatch === null ? null : Number(parentMatch[1]),
    subIssues: subs ?? 0,
    body: typeof value.body === "string" ? value.body : "",
    url: stringField(value, "html_url"),
    totalBlockedBy: deps === null ? null : numberField(deps, "total_blocked_by"),
    totalBlocking: deps === null ? null : numberField(deps, "total_blocking"),
    isPullRequest: value.pull_request !== undefined && value.pull_request !== null,
  };
};

const parseDependencyRef = (value: unknown, repo: string, apiBase: string): TicketDependencyRef => {
  if (!isRecord(value) || typeof value.number !== "number") {
    throw new Error("GitHub returned a dependency without a number");
  }
  const owner = repoOfUrl(value.repository_url, apiBase);
  const id = String(value.number);
  return {
    id,
    displayId: `#${id}`,
    externalScope: owner === null || owner === repo.toLowerCase() ? null : owner,
    state: value.state === "closed" ? "closed" : "open",
  };
};

const readDependencies = async (
  get: GitHubGet,
  apiBase: string,
  repo: string,
  issue: RawGitHubIssue,
  direction: "blocked_by" | "blocking",
): Promise<DependencyList> => {
  const expected = direction === "blocked_by" ? issue.totalBlockedBy : issue.totalBlocking;
  if (expected === null) return { status: "missing", reason: "GitHub did not report a dependency summary" };
  try {
    const url = `${apiBase}/repos/${repo}/issues/${issue.number}/dependencies/${direction}?per_page=${GITHUB_PER_PAGE}`;
    const items = (await readAllPages(get, url, (body) => body, apiBase)).items.map((item) =>
      parseDependencyRef(item, repo, apiBase),
    );
    if (items.length !== expected) {
      const noun = direction === "blocked_by" ? "blockers" : "dependants";
      return { status: "missing", reason: `GitHub counted ${expected} ${noun} but returned ${items.length}` };
    }
    return { status: "loaded", items };
  } catch (error) {
    return { status: "missing", reason: reasonFor(error) };
  }
};

const parseRef = (value: unknown): { ref: string; sha: string; repo: string | null } => {
  const r = asRecord(value);
  return {
    ref: stringField(r, "ref") ?? "",
    sha: stringField(r, "sha") ?? "",
    repo: stringField(asRecord(r.repo), "full_name"),
  };
};

const parsePull = (value: unknown): Omit<PullRequestRecord, "checkRuns" | "statuses" | "reviews"> => {
  const pr = asRecord(value);
  const number = numberField(pr, "number");
  if (number === null) throw new Error("GitHub returned a pull request without a number");
  const head = parseRef(pr.head);
  const base = parseRef(pr.base);
  const stack = isRecord(pr.stack) ? pr.stack : null;
  const stackNumber = stack === null ? null : numberField(stack, "number");
  return {
    number,
    state: pr.state === "open" ? "open" : "closed",
    merged: typeof pr.merged_at === "string",
    draft: pr.draft === true,
    headRef: head.ref,
    headSha: head.sha,
    headRepo: head.repo?.toLowerCase() ?? null,
    baseRef: base.ref,
    baseSha: base.sha,
    createdAt: stringField(pr, "created_at") ?? "",
    author: stringField(asRecord(pr.user), "login"),
    stack:
      stack === null || stackNumber === null
        ? null
        : { number: stackNumber, position: numberField(stack, "position") ?? 0, size: numberField(stack, "size") ?? 0 },
  };
};

export const parseStack = (value: unknown): NativeStack => {
  const stack = asRecord(value);
  const number = numberField(stack, "number");
  if (number === null) throw new Error("GitHub returned a stack without a number");
  const pulls = Array.isArray(stack.pull_requests) ? stack.pull_requests : [];
  return {
    number,
    baseRef: parseRef(stack.base).ref,
    createdAt: stringField(stack, "created_at") ?? "",
    pulls: pulls.map((item): StackMember => {
      const member = asRecord(item);
      const head = parseRef(member.head);
      return {
        number: numberField(member, "number") ?? 0,
        state: member.state === "open" ? "open" : "closed",
        merged: typeof member.merged_at === "string",
        headRef: head.ref,
        headSha: head.sha,
      };
    }),
  };
};

const parseReview = (value: unknown): PullReview => {
  const review = asRecord(value);
  const user = isRecord(review.user) ? review.user : null;
  return {
    id: numberField(review, "id") ?? 0,
    state: stringField(review, "state") ?? "",
    commitId: stringField(review, "commit_id"),
    author: user === null ? null : stringField(user, "login"),
    authorIsBot: user === null || user.type !== "User",
    association: stringField(review, "author_association") ?? "NONE",
  };
};

const parseCheckRun = (value: unknown): CheckRun => {
  const run = asRecord(value);
  return {
    id: numberField(run, "id") ?? 0,
    name: stringField(run, "name") ?? "",
    appSlug: isRecord(run.app) ? stringField(run.app, "slug") : null,
    externalId: stringField(run, "external_id"),
    headSha: stringField(run, "head_sha") ?? "",
    status: stringField(run, "status") ?? "",
    conclusion: stringField(run, "conclusion"),
  };
};

const parseComment = (value: unknown): TicketComment => {
  const comment = asRecord(value);
  const user = isRecord(comment.user) ? comment.user : null;
  const id = numberField(comment, "id");
  return {
    ...(id !== null ? { id: String(id) } : {}),
    author: (user === null ? null : stringField(user, "login")) ?? "ghost",
    authorIsBot: user === null || user.type !== "User",
    association: stringField(comment, "author_association") ?? "NONE",
    body: stringField(comment, "body") ?? "",
    createdAt: stringField(comment, "created_at") ?? "",
  };
};

const attempt = async <T>(read: () => Promise<T>): Promise<Evidence<T>> => {
  try {
    return loaded(await read());
  } catch (error) {
    return missing(reasonFor(error));
  }
};

const softly = async <T>(read: () => Promise<T>): Promise<Evidence<T>> => {
  try {
    return await attempt(read);
  } catch (error) {
    return missing(error instanceof Error ? error.message : String(error));
  }
};

const readCheckRuns = async (get: GitHubGet, apiBase: string, repo: string, sha: string): Promise<readonly CheckRun[]> => {
  const url = `${apiBase}/repos/${repo}/commits/${sha}/check-runs?filter=latest&per_page=${GITHUB_PER_PAGE}`;
  const { items, firstBody } = await readAllPages(get, url, (body) => asRecord(body).check_runs, apiBase);
  const total = numberField(asRecord(firstBody), "total_count");
  if (total !== null && total !== items.length) {
    throw new Error(`GitHub counted ${total} check runs on ${sha.slice(0, 7)} but returned ${items.length}`);
  }
  return items.map(parseCheckRun);
};

const readCombinedStatus = async (get: GitHubGet, apiBase: string, repo: string, sha: string): Promise<CombinedStatus> => {
  const body = asRecord(await readOne(get, `${apiBase}/repos/${repo}/commits/${sha}/status?per_page=${GITHUB_PER_PAGE}`, apiBase));
  const state = stringField(body, "state");
  const total = numberField(body, "total_count");
  if (
    state === null ||
    !["success", "failure", "error", "pending"].includes(state) ||
    total === null ||
    !Number.isInteger(total) ||
    total < 0
  ) {
    throw new Error("GitHub returned an incomplete combined commit status");
  }
  return { state, total };
};

const readPullEvidence = async (
  get: GitHubGet,
  apiBase: string,
  repo: string,
  policy: QueuePolicy,
): Promise<{
  readonly defaultBranch: Evidence<{ readonly name: string; readonly sha: string }>;
  readonly pulls: Evidence<readonly PullRequestRecord[]>;
  readonly stacks: Evidence<readonly NativeStack[]>;
}> => {
  const defaultBranch = await softly(async () => {
    const repoBody = asRecord(await readOne(get, `${apiBase}/repos/${repo}`, apiBase));
    const name = stringField(repoBody, "default_branch");
    if (name === null) throw new Error("GitHub did not report a default branch");
    const branchBody = asRecord(
      await readOne(get, `${apiBase}/repos/${repo}/branches/${encodeURIComponent(name)}`, apiBase),
    );
    const sha = stringField(asRecord(branchBody.commit), "sha");
    if (sha === null) throw new Error(`GitHub did not report the head of ${name}`);
    return { name, sha };
  });

  let stacksEvidence: Evidence<readonly NativeStack[]>;
  if (policy.stackMode === "github-native") {
    const stacks = await attempt(async () =>
      (await readAllPages(get, `${apiBase}/repos/${repo}/stacks?per_page=${GITHUB_PER_PAGE}`, (body) => body, apiBase)).items.map(
        parseStack,
      ),
    );
    stacksEvidence =
      stacks.status === "missing" && stacks.reason.includes("HTTP 404")
        ? missing(`${stacks.reason}; stacked pull requests are not enabled or not visible to this token`)
        : stacks;
  } else {
    stacksEvidence = loaded([]);
  }

  const listed = await attempt(async () =>
    (await readAllPages(get, `${apiBase}/repos/${repo}/pulls?state=all&per_page=${GITHUB_PER_PAGE}`, (body) => body, apiBase)).items.map(
      parsePull,
    ),
  );
  if (listed.status === "missing") return { defaultBranch, pulls: listed, stacks: stacksEvidence };

  const sameRepo = repo.toLowerCase();
  const pulls: PullRequestRecord[] = [];
  const evidenceCache = new Map<number, Pick<PullRequestRecord, "checkRuns" | "statuses" | "reviews">>();

  for (const pr of listed.value) {
    const runnerOpen =
      pr.state === "open" && ticketIdOfBranch(pr.headRef, policy.branchPrefix) !== null && pr.headRepo === sameRepo;
    if (!runnerOpen) {
      pulls.push({ ...pr, checkRuns: null, statuses: null, reviews: null });
      continue;
    }
    let evidence = evidenceCache.get(pr.number);
    if (evidence === undefined) {
      evidence = {
        reviews: await attempt(async () =>
          (
            await readAllPages(
              get,
              `${apiBase}/repos/${repo}/pulls/${pr.number}/reviews?per_page=${GITHUB_PER_PAGE}`,
              (body) => body,
              apiBase,
            )
          ).items.map(parseReview),
        ),
        checkRuns: await softly(() => readCheckRuns(get, apiBase, repo, pr.headSha)),
        statuses: await softly(() => readCombinedStatus(get, apiBase, repo, pr.headSha)),
      };
      evidenceCache.set(pr.number, evidence);
    }
    pulls.push({ ...pr, ...evidence });
  }

  return { defaultBranch, pulls: loaded(pulls), stacks: stacksEvidence };
};

const resolveExplicitIssue = async (
  get: GitHubGet,
  apiBase: string,
  repo: string,
  issueNumber: number,
  listed: Map<number, RawGitHubIssue>,
): Promise<{ lookup: ExplicitTicketLookup; issue: RawGitHubIssue | null }> => {
  const id = String(issueNumber);
  const displayId = `#${id}`;
  const known = listed.get(issueNumber);
  if (known !== undefined) {
    return known.isPullRequest
      ? {
          lookup: { id, displayId, status: "not-a-ticket", detail: `${displayId} is a pull request, not an issue` },
          issue: null,
        }
      : { lookup: { id, displayId, status: "found" }, issue: known };
  }
  const url = `${apiBase}/repos/${repo}/issues/${issueNumber}`;
  const response = await get(url);
  if (response.status === 404 || response.status === 410) {
    return {
      lookup: { id, displayId, status: "not-found", detail: `issue ${displayId} does not exist in ${repo}` },
      issue: null,
    };
  }
  if (response.status !== 200) throw new HttpError(response.status, url, apiBase);
  const issue = parseRawIssue(response.body);
  return issue.isPullRequest
    ? {
        lookup: { id, displayId, status: "not-a-ticket", detail: `${displayId} is a pull request, not an issue` },
        issue: null,
      }
    : { lookup: { id, displayId, status: "found" }, issue };
};

export interface ReadOnlyGitHubTrackerOptions {
  /** `owner/name` repository slug. */
  readonly repo: string;
  /** Read-only HTTP GET transport. */
  readonly get: GitHubGet;
  readonly policy?: QueuePolicy;
  readonly apiBase?: string;
}

export interface GitHubTrackerOptions {
  /** `owner/name` repository slug. */
  readonly repo: string;
  /** Full HTTP client supporting GET and mutations. */
  readonly client: GitHubHttpClient;
  readonly policy?: QueuePolicy;
  readonly apiBase?: string;
}

/**
 * Creates a strictly read-only GitHub Issues `IssueTracker` suitable for
 * queue preview and pre-claim inspection.
 */
export const createReadOnlyGitHubIssueTracker = (options: ReadOnlyGitHubTrackerOptions): ReadOnlyIssueTracker => {
  const repo = parseRepositorySlug(options.repo);
  const apiBase = (options.apiBase ?? GITHUB_API_BASE).replace(/\/+$/, "");
  const defaultPolicy = options.policy ?? DEFAULT_QUEUE_POLICY;
  const { get } = options;

  return {
    trackerType: "github-issues",

    async readQueueSnapshot(readOptions: ReadQueueSnapshotOptions = {}): Promise<QueueSnapshot> {
      const policy = readOptions.policy ?? defaultPolicy;
      const evidence = await readPullEvidence(get, apiBase, repo, policy);

      const withRunnerPulls = new Set<number>();
      if (evidence.pulls.status === "loaded") {
        for (const pr of evidence.pulls.value) {
          const ticketId = ticketIdOfBranch(pr.headRef, policy.branchPrefix);
          if (pr.state === "open" && ticketId !== null && /^[1-9]\d{0,8}$/.test(ticketId) && pr.headRepo === repo.toLowerCase()) {
            withRunnerPulls.add(Number(ticketId));
          }
        }
      }

      const listing = (
        await readAllPages(get, `${apiBase}/repos/${repo}/issues?state=all&per_page=${GITHUB_PER_PAGE}`, (body) => body, apiBase)
      ).items.map(parseRawIssue);
      const firstCopy = new Map<number, RawGitHubIssue>();
      for (const issue of listing) {
        if (!firstCopy.has(issue.number)) firstCopy.set(issue.number, issue);
      }

      const explicitNumber =
        readOptions.explicitTicketId !== undefined && readOptions.explicitTicketId !== null
          ? parseGitHubIssueNumber(readOptions.explicitTicketId)
          : null;
      const explicitResolved =
        explicitNumber === null ? null : await resolveExplicitIssue(get, apiBase, repo, explicitNumber, firstCopy);

      const issues = listing.filter((issue) => !issue.isPullRequest);
      if (explicitResolved?.issue !== null && explicitResolved?.issue !== undefined && !firstCopy.has(explicitResolved.issue.number)) {
        issues.push(explicitResolved.issue);
        firstCopy.set(explicitResolved.issue.number, explicitResolved.issue);
      }

      const trackedLabelSet = new Set(trackedLabelsOf(policy.labels));
      const targetedNumbers = new Set(
        (readOptions.targetTicketIds ?? []).map((id) => parseGitHubIssueNumber(id)),
      );
      const isTrackedIssue = (issue: RawGitHubIssue): boolean =>
        issue.state === "open" &&
        (issue.labels.some((label) => trackedLabelSet.has(label)) ||
          issue.number === explicitResolved?.issue?.number ||
          withRunnerPulls.has(issue.number) ||
          targetedNumbers.has(issue.number));

      const pending = [...firstCopy.values()]
        .filter((issue) => !issue.isPullRequest && isTrackedIssue(issue))
        .map((issue) => issue.number)
        .sort((a, b) => a - b);

      const dependencies = new Map<number, { blockedBy: DependencyList; blocking: DependencyList }>();
      while (pending.length > 0) {
        const number = pending.shift();
        if (number === undefined || dependencies.has(number)) continue;
        const issue = firstCopy.get(number);
        if (issue === undefined || issue.isPullRequest || issue.state !== "open") continue;
        const blockedBy = await readDependencies(get, apiBase, repo, issue, "blocked_by");
        const blocking = await readDependencies(get, apiBase, repo, issue, "blocking");
        dependencies.set(number, { blockedBy, blocking });
        if (blockedBy.status === "loaded") {
          for (const blocker of blockedBy.items) {
            if (blocker.externalScope === null && blocker.state === "open" && /^[1-9]\d{0,8}$/.test(blocker.id)) {
              pending.push(Number(blocker.id));
            }
          }
        }
      }

      const notRead: DependencyList = { status: "missing", reason: "not read because the runner does not track this ticket" };
      const tickets: TrackedTicket[] = issues.map((issue) => ({
        id: String(issue.number),
        displayId: `#${issue.number}`,
        title: issue.title,
        state: issue.state,
        labels: issue.labels,
        parentId: issue.parent === null ? null : String(issue.parent),
        subIssueCount: issue.subIssues,
        body: issue.body,
        blockedBy: dependencies.get(issue.number)?.blockedBy ?? notRead,
        blocking: dependencies.get(issue.number)?.blocking ?? notRead,
        ...(issue.url !== null ? { url: issue.url } : {}),
      }));

      return {
        trackerType: "github-issues",
        scope: repo.toLowerCase(),
        tickets,
        explicit: explicitResolved?.lookup ?? null,
        ...evidence,
        policy,
      };
    },

    async readComments(ticketId: TicketId): Promise<readonly TicketComment[]> {
      const issueNumber = parseGitHubIssueNumber(ticketId);
      const { items } = await readAllPages(
        get,
        `${apiBase}/repos/${repo}/issues/${issueNumber}/comments?per_page=${GITHUB_PER_PAGE}`,
        (body) => body,
        apiBase,
      );
      return items.map(parseComment);
    },

    async readParentSpec(parentId: TicketId): Promise<ParentSpec | null> {
      const issueNumber = parseGitHubIssueNumber(parentId);
      const url = `${apiBase}/repos/${repo}/issues/${issueNumber}`;
      const response = await get(url);
      if (response.status === 404 || response.status === 410) return null;
      if (response.status !== 200) throw new HttpError(response.status, url, apiBase);
      const raw = parseRawIssue(response.body);
      if (raw.isPullRequest) return null;
      return {
        id: String(raw.number),
        displayId: `#${raw.number}`,
        title: raw.title,
        body: raw.body,
      };
    },
  };
};

/**
 * Creates a full read-write GitHub Issues `IssueTracker` adapter.
 */
export const createGitHubIssueTracker = (options: GitHubTrackerOptions): IssueTracker => {
  const repo = parseRepositorySlug(options.repo);
  const apiBase = (options.apiBase ?? GITHUB_API_BASE).replace(/\/+$/, "");
  const policy = options.policy ?? DEFAULT_QUEUE_POLICY;
  const reader = createReadOnlyGitHubIssueTracker({
    repo,
    get: options.client.get,
    policy,
    apiBase,
  });

  return {
    ...reader,

    async setStage(ticketId: TicketId, stage: TicketStage | null): Promise<StageTransitionResult> {
      const issueNumber = parseGitHubIssueNumber(ticketId);
      const issueUrl = `${apiBase}/repos/${repo}/issues/${issueNumber}`;
      const raw = parseRawIssue(await readOne(options.client.get, issueUrl, apiBase));
      const plan = planStageLabelTransition(raw.labels, stage, policy.labels);

      if (!plan.changed) {
        return {
          ticketId: String(issueNumber),
          stage,
          changed: false,
          addedLabels: [],
          removedLabels: [],
        };
      }

      for (const label of plan.removedLabels) {
        const deleteUrl = `${apiBase}/repos/${repo}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`;
        const response = await options.client.request("DELETE", deleteUrl);
        if (response.status !== 200 && response.status !== 204 && response.status !== 404) {
          throw new HttpError(response.status, deleteUrl, apiBase);
        }
      }

      if (plan.addedLabels.length > 0) {
        const addUrl = `${apiBase}/repos/${repo}/issues/${issueNumber}/labels`;
        const response = await options.client.request("POST", addUrl, { labels: plan.addedLabels });
        if (response.status !== 200 && response.status !== 201) {
          throw new HttpError(response.status, addUrl, apiBase);
        }
      }

      return {
        ticketId: String(issueNumber),
        stage,
        changed: true,
        addedLabels: plan.addedLabels,
        removedLabels: plan.removedLabels,
      };
    },

    async postHandover(ticketId: TicketId, body: string): Promise<HandoverPostResult> {
      const issueNumber = parseGitHubIssueNumber(ticketId);
      const commentUrl = `${apiBase}/repos/${repo}/issues/${issueNumber}/comments`;
      const response = await options.client.request("POST", commentUrl, { body });
      if (response.status !== 200 && response.status !== 201) {
        throw new HttpError(response.status, commentUrl, apiBase);
      }
      const record = asRecord(response.body);
      const id = numberField(record, "id");
      const url = stringField(record, "html_url");
      return {
        ticketId: String(issueNumber),
        ...(id !== null ? { commentId: String(id) } : {}),
        ...(url !== null ? { url } : {}),
      };
    },

    linkPullRequest(ticketId: TicketId): Promise<PullRequestLinkResult> {
      return Promise.resolve({ ticketId: String(parseGitHubIssueNumber(ticketId)), linked: false });
    },
  };
};
