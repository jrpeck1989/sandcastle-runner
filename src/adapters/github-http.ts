/**
 * GitHub REST API HTTP transports shared by the GitHub Issues adapter.
 *
 * Separates a strictly read-only GET transport (`GitHubGet`) from the full
 * read-write client (`GitHubHttpClient`), and refuses any URL or pagination
 * link outside the configured HTTPS GitHub API origin.
 */
import { isRecord } from "../core/primitives.ts";

export const GITHUB_API_BASE = "https://api.github.com";
export const GITHUB_PER_PAGE = 100;

export interface GitHubResponse {
  readonly status: number;
  readonly headers: {
    readonly link?: string;
    readonly rateLimitRemaining?: string;
    readonly retryAfter?: string;
  };
  readonly body: unknown;
}

/** A strictly read-only GitHub API GET call. */
export type GitHubGet = (url: string) => Promise<GitHubResponse>;

export type GitHubMutationMethod = "POST" | "PUT" | "PATCH" | "DELETE";

/** A mutating GitHub API request (never exposed to read-only preview). */
export type GitHubRequest = (method: GitHubMutationMethod, url: string, body?: unknown) => Promise<GitHubResponse>;

export interface GitHubHttpClient {
  readonly get: GitHubGet;
  readonly request: GitHubRequest;
}

const normalizeApiBase = (apiBase: string): string => {
  const trimmed = apiBase.trim().replace(/\/+$/, "");
  if (!trimmed.startsWith("https://")) {
    throw new Error(`GitHub API base URL must use https://, got "${apiBase}"`);
  }
  return trimmed;
};

const assertApiUrl = (url: string, apiBase: string): void => {
  if (!url.startsWith(`${apiBase}/`)) {
    throw new Error(`Refusing to call a URL outside the GitHub API: ${url}`);
  }
};

const parseResponse = async (response: Response): Promise<GitHubResponse> => {
  const link = response.headers.get("link");
  const rateLimitRemaining = response.headers.get("x-ratelimit-remaining");
  const retryAfter = response.headers.get("retry-after");
  const text = await response.text();
  return {
    status: response.status,
    headers: {
      ...(link === null ? {} : { link }),
      ...(rateLimitRemaining === null ? {} : { rateLimitRemaining }),
      ...(retryAfter === null ? {} : { retryAfter }),
    },
    body: text === "" ? null : (JSON.parse(text) as unknown),
  };
};

/** Builds a strictly read-only authenticated GET transport for the GitHub REST API. */
export const createGitHubReadOnlyTransport = (
  token: string,
  fetchFn: typeof fetch = fetch,
  apiBase: string = GITHUB_API_BASE,
): GitHubGet => {
  const base = normalizeApiBase(apiBase);
  return async (url) => {
    assertApiUrl(url, base);
    const response = await fetchFn(url, {
      method: "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "sandcastle-runner",
      },
    });
    return parseResponse(response);
  };
};

/** Builds a full authenticated HTTP client (GET + mutations) for the GitHub REST API. */
export const createGitHubHttpClient = (
  token: string,
  fetchFn: typeof fetch = fetch,
  apiBase: string = GITHUB_API_BASE,
): GitHubHttpClient => {
  const base = normalizeApiBase(apiBase);
  const get = createGitHubReadOnlyTransport(token, fetchFn, base);
  const request: GitHubRequest = async (method, url, body) => {
    assertApiUrl(url, base);
    const response = await fetchFn(url, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "sandcastle-runner",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return parseResponse(response);
  };
  return { get, request };
};

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, url: string, apiBase: string = GITHUB_API_BASE) {
    super(`GitHub returned HTTP ${status} for ${url.replace(apiBase, "")}`);
    this.status = status;
  }
}

export const numberField = (record: Record<string, unknown>, key: string): number | null =>
  typeof record[key] === "number" ? record[key] : null;

export const stringField = (record: Record<string, unknown>, key: string): string | null =>
  typeof record[key] === "string" ? record[key] : null;

export const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

const nextLink = (link: string | undefined, apiBase: string): string | null => {
  const url = link
    ?.split(",")
    .map((part) => /<([^>]+)>;\s*rel="next"/.exec(part.trim())?.[1])
    .find((found) => found !== undefined);
  if (url === undefined) return null;
  if (!url.startsWith(`${apiBase}/`)) {
    throw new Error(`GitHub returned an unexpected pagination link: ${url}`);
  }
  return url;
};

/** Executes a single GET that must succeed with HTTP 200. */
export const readOne = async (get: GitHubGet, url: string, apiBase: string = GITHUB_API_BASE): Promise<unknown> => {
  const response = await get(url);
  if (response.status !== 200) throw new HttpError(response.status, url, apiBase);
  return response.body;
};

/**
 * Reads every item across all paginated pages following `Link: rel="next"`.
 * `pick` extracts the list from wrapped responses (e.g., `{ check_runs: [...] }`).
 */
export const readAllPages = async (
  get: GitHubGet,
  firstUrl: string,
  pick: (body: unknown) => unknown = (body) => body,
  apiBase: string = GITHUB_API_BASE,
): Promise<{ items: unknown[]; firstBody: unknown }> => {
  const base = normalizeApiBase(apiBase);
  const items: unknown[] = [];
  let firstBody: unknown = null;
  for (let url: string | null = firstUrl; url !== null; ) {
    const response = await get(url);
    if (response.status !== 200) throw new HttpError(response.status, url, base);
    const list = pick(response.body);
    if (!Array.isArray(list)) throw new Error(`GitHub returned a non-list page for ${url}`);
    if (items.length === 0 && firstBody === null) firstBody = response.body;
    items.push(...(list as unknown[]));
    url = nextLink(response.headers.link, base);
  }
  return { items, firstBody };
};

/** Converts an HTTP error into a human-readable reason; rethrows programmer/network bugs. */
export const reasonFor = (error: unknown): string => {
  if (error instanceof HttpError) return error.message;
  throw error;
};
