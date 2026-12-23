/** A Linear workspace whose code is on GitHub: both stateful doubles behind one `fetch`, routed by host. */
import { branchForTicket, DEFAULT_BRANCH_PREFIX } from "../../src/core/pull-evidence.ts";
import { createFakeGitHub, TEST_MAIN_SHA, type FakeGitHub, type FakeGitHubOptions, type FixturePull } from "./fake-github.ts";
import { createFakeLinearServer, type FakeLinearServer } from "./fake-linear.ts";

export const LINEAR_KEY = "test-linear-api-key-on-github";
export const GITHUB_TOKEN = "test-github-token-on-linear";
export const REVIEW_APP = "sandcastle-review-app";

export type LinearSeed = Parameters<typeof createFakeLinearServer>[0][number];

const QUEUED = ["ready-for-agent", "factory:run"];

export const queuedTicket = (id: string, overrides: Partial<LinearSeed> = {}): LinearSeed => ({
  id,
  title: `Ticket ${id}`,
  labels: QUEUED,
  ...overrides,
});

/** A ticket whose runner PR is open and waits for a person. */
export const awaitingTicket = (id: string, overrides: Partial<LinearSeed> = {}): LinearSeed =>
  queuedTicket(id, { labels: [...QUEUED, "factory:awaiting-human"], ...overrides });

const PASSED = { name: "CI", conclusion: "success" } as const;

/** A runner PR for a ticket such as `ENG-1`, with passing checks and an independent approval unless overridden. */
export const runnerPull = (
  number: number,
  ticketId: string,
  overrides: Partial<Omit<FixturePull, "issue" | "branchPrefix">> & { readonly approved?: boolean } = {},
): FixturePull => {
  const { approved = true, ...rest } = overrides;
  const [, team = "", issue = ""] = /^(.*-)(\d+)$/.exec(ticketId) ?? [];
  const baseSha = rest.baseSha ?? TEST_MAIN_SHA;
  return {
    number,
    issue: Number(issue),
    branchPrefix: `${DEFAULT_BRANCH_PREFIX}${team}`,
    headSha: String(number % 10).repeat(40),
    checks: [
      PASSED,
      ...(approved
        ? [{ name: "factory/independent-review", conclusion: "success", app: REVIEW_APP, externalId: `pr-${String(number)}:${baseSha}` }]
        : []),
    ],
    ...rest,
  };
};

/** A runner PR for `ticketId` that sits on the PR of another ticket. */
export const stackedPull = (number: number, ticketId: string, below: FixturePull, belowTicket: string): FixturePull =>
  runnerPull(number, ticketId, { baseRef: branchForTicket(belowTicket), baseSha: below.headSha });

export interface LinearOnGitHub {
  readonly linear: FakeLinearServer;
  readonly github: FakeGitHub;
  readonly fetchFn: typeof fetch;
}

export const createLinearOnGitHub = (
  tickets: readonly LinearSeed[],
  options: FakeGitHubOptions = {},
): LinearOnGitHub => {
  const linear = createFakeLinearServer(tickets, { apiKey: LINEAR_KEY, teamKey: "ENG" });
  const github = createFakeGitHub([], { pageSize: 50, ...options });
  const fetchFn: typeof fetch = (input, init) => {
    const { host } = new URL(input instanceof Request ? input.url : input.toString());
    if (host === "api.linear.app") return linear.fetchFn(input, init);
    if (host === "api.github.com") return github.fetchFn(input, init);
    throw new Error(`Unexpected request to ${host}`);
  };
  return { linear, github, fetchFn };
};
