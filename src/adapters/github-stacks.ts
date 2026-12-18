/**
 * GitHub REST adapters for `stack.mode: "github-native"`. None of them can
 * merge a PR.
 *
 * - Stack registrar: only `GET /stacks`, `POST /stacks` and
 *   `POST /stacks/{n}/add`, documented at https://docs.github.com/rest/pulls/stacks.
 * - PR base editor: only the `base` field of `PATCH /pulls/{n}`.
 * - Change request reader: one formal review and the inline comments submitted
 *   with it. It never reads ordinary PR comments.
 */
import type { ChangeRequestReader } from "../core/change-requests.ts";
import type { GitHubStackRegistrar } from "../core/native-stacks.ts";
import type { NativeStack } from "../core/pull-evidence.ts";
import { parseRepositorySlug } from "../core/queue-preview.ts";
import type { PullBaseEditor } from "../core/restack.ts";
import type { GitHubHostAdapterOptions } from "./github-host.ts";
import { asRecord, GITHUB_API_BASE, GITHUB_PER_PAGE, HttpError, numberField, readAllPages, readOne, stringField } from "./github-http.ts";
import { parseStack } from "./github-issues-tracker.ts";

const apiBaseOf = (options: GitHubHostAdapterOptions): string => (options.apiBase ?? GITHUB_API_BASE).replace(/\/+$/, "");
const repoUrlOf = (options: GitHubHostAdapterOptions): string => `${apiBaseOf(options)}/repos/${parseRepositorySlug(options.repo)}`;

export const createGitHubStackRegistrar = (options: GitHubHostAdapterOptions): GitHubStackRegistrar => {
  const apiBase = apiBaseOf(options);
  const stacksUrl = `${repoUrlOf(options)}/stacks`;
  const { client } = options;

  const write = async (url: string, pullNumbers: readonly number[], expected: number): Promise<NativeStack> => {
    const response = await client.request("POST", url, { pull_requests: pullNumbers });
    if (response.status !== expected) throw new HttpError(response.status, url, apiBase);
    return parseStack(response.body);
  };

  return {
    listStacks: async () =>
      (await readAllPages(client.get, `${stacksUrl}?per_page=${GITHUB_PER_PAGE}`, (body) => body, apiBase)).items.map(parseStack),
    createStack: (pullNumbers) => write(stacksUrl, pullNumbers, 201),
    addToStack: (stackNumber, pullNumbers) => write(`${stacksUrl}/${stackNumber}/add`, pullNumbers, 200),
  };
};

export const createGitHubPullBaseEditor = (options: GitHubHostAdapterOptions): PullBaseEditor => ({
  setPullBase: async (pullNumber, baseBranch) => {
    const url = `${repoUrlOf(options)}/pulls/${pullNumber}`;
    const response = await options.client.request("PATCH", url, { base: baseBranch });
    if (response.status !== 200) throw new HttpError(response.status, url, apiBaseOf(options));
  },
});

export const createGitHubChangeRequestReader = (options: GitHubHostAdapterOptions): ChangeRequestReader => ({
  readChangeRequest: async (pullNumber, reviewId) => {
    const { get } = options.client;
    const reviewUrl = `${repoUrlOf(options)}/pulls/${pullNumber}/reviews/${reviewId}`;
    const review = asRecord(await readOne(get, reviewUrl, apiBaseOf(options)));
    const comments = await readAllPages(get, `${reviewUrl}/comments?per_page=${GITHUB_PER_PAGE}`, (body) => body, apiBaseOf(options));
    return {
      body: stringField(review, "body") ?? "",
      comments: comments.items.map(asRecord).map((comment) => ({
        path: stringField(comment, "path") ?? "(unknown file)",
        line: numberField(comment, "line"),
        body: stringField(comment, "body") ?? "",
      })),
    };
  },
});
