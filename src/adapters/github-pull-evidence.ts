/**
 * Reads what GitHub knows about runner PRs: pull requests, their checks,
 * statuses and reviews, GitHub Native Stacks, and the Main Branch.
 *
 * Every tracker whose code is on GitHub uses this reader, so a Linear ticket and
 * a GitHub issue are judged on the same evidence. Read-only: it holds a GET transport.
 */
import type { PullEvidence, QueuePolicy } from "../core/issue-tracker.ts";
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
  numberField,
  readAllPages,
  readOne,
  reasonFor,
  stringField,
  type GitHubGet,
} from "./github-http.ts";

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

/** Reads the evidence for one queue snapshot. */
export type PullEvidenceReader = (policy: QueuePolicy) => Promise<PullEvidence>;

export interface GitHubPullEvidenceOptions {
  /** `owner/name` repository slug. */
  readonly repo: string;
  readonly get: GitHubGet;
  readonly apiBase?: string;
}

export const createGitHubPullEvidenceReader = (options: GitHubPullEvidenceOptions): PullEvidenceReader => {
  const repo = parseRepositorySlug(options.repo);
  const repository = repo.toLowerCase();
  const apiBase = (options.apiBase ?? GITHUB_API_BASE).replace(/\/+$/, "");
  const { get } = options;

  return async (policy) => {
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
    if (listed.status === "missing") return { repository, defaultBranch, pulls: listed, stacks: stacksEvidence };

    const pulls: PullRequestRecord[] = [];
    const evidenceCache = new Map<number, Pick<PullRequestRecord, "checkRuns" | "statuses" | "reviews">>();

    for (const pr of listed.value) {
      const runnerOpen =
        pr.state === "open" && ticketIdOfBranch(pr.headRef, policy.branchPrefix) !== null && pr.headRepo === repository;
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

    return { repository, defaultBranch, pulls: loaded(pulls), stacks: stacksEvidence };
  };
};
