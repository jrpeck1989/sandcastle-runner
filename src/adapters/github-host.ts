/**
 * GitHub REST API adapters for the strictly separated Publish and Report
 * authority boundaries:
 * - `createGitHubPullRequestPublisher`: uses ONLY Contents + Pull Requests
 *   endpoints (`/pulls`, `/branches`, `/compare`). Never touches `/check-runs`.
 * - `createGitHubReviewCheckReporter`: uses ONLY Checks write + PR read
 *   endpoints (`GET /pulls/:n`, `POST /check-runs`). Never creates/updates PRs
 *   or writes repository contents.
 */
import type {
  CreatePullRequestInput,
  GitHostCheckReporter,
  GitHostPublisher,
  PublishedPullRequest,
  RemoteBranchRef,
  ReportReviewCheckInput,
  ReportedCheckRun,
  UpdatePullRequestInput,
} from "../core/engine-ports.ts";
import { isRecord } from "../core/primitives.ts";
import { parseRepositorySlug } from "../core/queue-preview.ts";
import {
  asRecord,
  GITHUB_API_BASE,
  GITHUB_PER_PAGE,
  HttpError,
  numberField,
  readAllPages,
  stringField,
  type GitHubHttpClient,
} from "./github-http.ts";

export interface GitHubHostAdapterOptions {
  /** `owner/name` repository slug. */
  readonly repo: string;
  readonly client: GitHubHttpClient;
  readonly apiBase?: string;
}

const parsePublishedPull = (value: unknown): PublishedPullRequest => {
  const pr = asRecord(value);
  const number = numberField(pr, "number");
  if (number === null) {
    throw new Error("GitHub returned a pull request without a number");
  }
  const head = asRecord(pr.head);
  const base = asRecord(pr.base);
  const headRepo = stringField(asRecord(head.repo), "full_name");
  return {
    number,
    url: stringField(pr, "html_url") ?? "",
    state: pr.state === "open" ? "open" : "closed",
    merged: typeof pr.merged_at === "string",
    draft: pr.draft === true,
    title: stringField(pr, "title") ?? "",
    body: typeof pr.body === "string" ? pr.body : "",
    headRef: stringField(head, "ref") ?? "",
    headSha: stringField(head, "sha") ?? "",
    headRepo: headRepo?.toLowerCase() ?? null,
    baseRef: stringField(base, "ref") ?? "",
    baseSha: stringField(base, "sha") ?? "",
  };
};

const parseReportedCheckRun = (value: unknown): ReportedCheckRun => {
  const run = asRecord(value);
  const id = numberField(run, "id");
  if (id === null) {
    throw new Error("GitHub returned a check run without an id");
  }
  const url = stringField(run, "html_url");
  const appSlug = isRecord(run.app) ? stringField(run.app, "slug") : null;
  return {
    id,
    name: stringField(run, "name") ?? "",
    headSha: stringField(run, "head_sha") ?? "",
    externalId: stringField(run, "external_id"),
    status: stringField(run, "status") ?? "",
    conclusion: stringField(run, "conclusion"),
    ...(url !== null ? { url } : {}),
    appSlug,
  };
};

/**
 * Creates a GitHub REST `GitHostPublisher` scoped strictly to PR/branch
 * operations (never writes GitHub Checks).
 */
export const createGitHubPullRequestPublisher = (options: GitHubHostAdapterOptions): GitHostPublisher => {
  const repo = parseRepositorySlug(options.repo);
  const owner = repo.slice(0, repo.indexOf("/"));
  const apiBase = (options.apiBase ?? GITHUB_API_BASE).replace(/\/+$/, "");
  const { client } = options;

  return {
    async findOpenPullRequests(headBranch: string): Promise<readonly PublishedPullRequest[]> {
      const headParam = encodeURIComponent(`${owner}:${headBranch}`);
      const url = `${apiBase}/repos/${repo}/pulls?state=open&head=${headParam}&per_page=${GITHUB_PER_PAGE}`;
      const { items } = await readAllPages(client.get, url, (body) => body, apiBase);
      return items.map(parsePublishedPull);
    },

    async createPullRequest(input: CreatePullRequestInput): Promise<PublishedPullRequest> {
      const url = `${apiBase}/repos/${repo}/pulls`;
      const response = await client.request("POST", url, {
        title: input.title,
        body: input.body,
        head: input.headBranch,
        base: input.baseBranch,
        draft: input.draft ?? false,
      });
      if (response.status !== 200 && response.status !== 201) {
        throw new HttpError(response.status, url, apiBase);
      }
      return parsePublishedPull(response.body);
    },

    async updatePullRequest(prNumber: number, input: UpdatePullRequestInput): Promise<PublishedPullRequest> {
      const url = `${apiBase}/repos/${repo}/pulls/${String(prNumber)}`;
      const response = await client.request("PATCH", url, {
        title: input.title,
        body: input.body,
      });
      if (response.status !== 200) {
        throw new HttpError(response.status, url, apiBase);
      }
      return parsePublishedPull(response.body);
    },

    async verifyRemoteBranch(branch: string): Promise<RemoteBranchRef | null> {
      const url = `${apiBase}/repos/${repo}/branches/${encodeURIComponent(branch)}`;
      const response = await client.get(url);
      if (response.status === 404) return null;
      if (response.status !== 200) throw new HttpError(response.status, url, apiBase);
      const body = asRecord(response.body);
      const sha = stringField(asRecord(body.commit), "sha");
      if (sha === null) {
        throw new Error(`GitHub did not report a commit SHA for branch "${branch}"`);
      }
      return { branch: stringField(body, "name") ?? branch, sha };
    },

    async isAncestor(baseSha: string, headSha: string): Promise<boolean> {
      if (baseSha === headSha) return true;
      const url = `${apiBase}/repos/${repo}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`;
      const response = await client.get(url);
      if (response.status === 404) return false;
      if (response.status !== 200) throw new HttpError(response.status, url, apiBase);
      const status = stringField(asRecord(response.body), "status");
      return status === "ahead" || status === "identical";
    },
  };
};

/**
 * Creates a GitHub REST `GitHostCheckReporter` scoped strictly to reading PR
 * metadata and writing independent review check runs (never creates/updates PRs
 * or mutates branches/issues).
 */
export const createGitHubReviewCheckReporter = (options: GitHubHostAdapterOptions): GitHostCheckReporter => {
  const repo = parseRepositorySlug(options.repo);
  const apiBase = (options.apiBase ?? GITHUB_API_BASE).replace(/\/+$/, "");
  const { client } = options;

  return {
    async getPullRequest(prNumber: number): Promise<PublishedPullRequest | null> {
      const url = `${apiBase}/repos/${repo}/pulls/${String(prNumber)}`;
      const response = await client.get(url);
      if (response.status === 404) return null;
      if (response.status !== 200) throw new HttpError(response.status, url, apiBase);
      return parsePublishedPull(response.body);
    },

    async reportReviewCheck(input: ReportReviewCheckInput): Promise<ReportedCheckRun> {
      const url = `${apiBase}/repos/${repo}/check-runs`;
      const response = await client.request("POST", url, {
        name: input.name,
        head_sha: input.headSha,
        external_id: input.externalId,
        status: input.status,
        conclusion: input.conclusion,
        output: {
          title: input.output.title,
          summary: input.output.summary,
          ...(input.output.text === undefined ? {} : { text: input.output.text }),
        },
      });
      if (response.status !== 200 && response.status !== 201) {
        throw new HttpError(response.status, url, apiBase);
      }
      return parseReportedCheckRun(response.body);
    },
  };
};
