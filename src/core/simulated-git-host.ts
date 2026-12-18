/**
 * Pure in-memory simulated GitHub host exposing strictly separated Publish
 * (`GitHostPublisher`) and Report (`GitHostCheckReporter`) authority boundaries
 * for deterministic engine tests, retry simulations, and `previewQueue` checks.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import type {
  GitHostCheckReporter,
  GitHostPublisher,
  PublishedPullRequest,
  ReportedCheckRun,
} from "./engine-ports.ts";
import { loaded, type CheckRun, type PullRequestRecord } from "./pull-evidence.ts";

export interface SimulatedGitHostOptions {
  readonly repo: string;
  readonly appSlug?: string;
  readonly branches?: Readonly<Record<string, string>>;
  /** Optional synthetic CI check runs attached to every created PR head (e.g. `ci/test: success`). */
  readonly ciChecks?: readonly { readonly name: string; readonly conclusion: string | null; readonly appSlug?: string }[];
  readonly initialPulls?: readonly PublishedPullRequest[];
  /** Optional ancestor predicate for testing ancestry checks. Defaults to `() => true`. */
  readonly isAncestor?: (baseSha: string, headSha: string) => boolean;
}

export interface SimulatedGitHost {
  readonly publisher: GitHostPublisher;
  readonly checkReporter: GitHostCheckReporter;
  readonly pulls: () => readonly PublishedPullRequest[];
  readonly checkRuns: (headSha?: string) => readonly ReportedCheckRun[];
  readonly stats: () => {
    readonly findCalls: number;
    readonly createCalls: number;
    readonly updateCalls: number;
    readonly getPullCalls: number;
    readonly reportCalls: number;
  };
  readonly setBranchTip: (branch: string, sha: string) => void;
  readonly mutatePull: (prNumber: number, patch: Partial<PublishedPullRequest>) => void;
  readonly failNextPublish: (message: string) => void;
  readonly failNextCheckReport: (message: string) => void;
  /** Exports current simulated PRs & check runs in `PullRequestRecord` format for `previewQueue` / `assessPullReadiness`. */
  readonly toPullRequestRecords: () => PullRequestRecord[];
}

export const createSimulatedGitHost = (options: SimulatedGitHostOptions): SimulatedGitHost => {
  const repo = options.repo;
  const appSlug = options.appSlug ?? "sandcastle-review-app";
  const branches = new Map<string, string>(Object.entries(options.branches ?? {}));
  const pullsMap = new Map<number, PublishedPullRequest>(
    (options.initialPulls ?? []).map((pr) => [pr.number, pr]),
  );
  const checkRunsList: ReportedCheckRun[] = [];
  let nextPrNumber = Math.max(0, ...pullsMap.keys()) + 1;
  let nextCheckId = 100;
  let findCalls = 0;
  let createCalls = 0;
  let updateCalls = 0;
  let getPullCalls = 0;
  let reportCalls = 0;
  let pendingPublishFailure: string | null = null;
  let pendingCheckReportFailure: string | null = null;

  const publisher: GitHostPublisher = {
    findOpenPullRequests: (headBranch) => {
      findCalls += 1;
      const open = [...pullsMap.values()].filter((pr) => pr.state === "open" && pr.headRef === headBranch);
      return Promise.resolve(open);
    },
    createPullRequest: (input) => {
      createCalls += 1;
      if (pendingPublishFailure !== null) {
        const msg = pendingPublishFailure;
        pendingPublishFailure = null;
        return Promise.reject(new Error(msg));
      }
      const prNumber = nextPrNumber;
      nextPrNumber += 1;
      const pr: PublishedPullRequest = {
        number: prNumber,
        url: `https://github.com/${repo}/pull/${String(prNumber)}`,
        state: "open",
        merged: false,
        draft: input.draft ?? false,
        title: input.title,
        body: input.body,
        headRef: input.headBranch,
        headSha: branches.get(input.headBranch) ?? "",
        headRepo: repo.toLowerCase(),
        baseRef: input.baseBranch,
        baseSha: branches.get(input.baseBranch) ?? "",
      };
      pullsMap.set(prNumber, pr);
      return Promise.resolve(pr);
    },
    updatePullRequest: (prNumber, input) => {
      updateCalls += 1;
      if (pendingPublishFailure !== null) {
        const msg = pendingPublishFailure;
        pendingPublishFailure = null;
        return Promise.reject(new Error(msg));
      }
      const existing = pullsMap.get(prNumber);
      if (existing === undefined) {
        return Promise.reject(new Error(`PR #${String(prNumber)} not found`));
      }
      const updated: PublishedPullRequest = {
        ...existing,
        title: input.title,
        body: input.body,
      };
      pullsMap.set(prNumber, updated);
      return Promise.resolve(updated);
    },
    verifyRemoteBranch: (branch) => {
      const sha = branches.get(branch);
      return Promise.resolve(sha === undefined ? null : { branch, sha });
    },
    isAncestor: (baseSha, headSha) =>
      Promise.resolve(options.isAncestor === undefined ? true : options.isAncestor(baseSha, headSha)),
  };

  const checkReporter: GitHostCheckReporter = {
    getPullRequest: (prNumber) => {
      getPullCalls += 1;
      return Promise.resolve(pullsMap.get(prNumber) ?? null);
    },
    reportReviewCheck: (input) => {
      reportCalls += 1;
      if (pendingCheckReportFailure !== null) {
        const msg = pendingCheckReportFailure;
        pendingCheckReportFailure = null;
        return Promise.reject(new Error(msg));
      }
      const id = nextCheckId;
      nextCheckId += 1;
      const run: ReportedCheckRun = {
        id,
        name: input.name,
        headSha: input.headSha,
        externalId: input.externalId,
        status: input.status,
        conclusion: input.conclusion,
        url: `https://github.com/${repo}/runs/${String(id)}`,
        appSlug,
      };
      checkRunsList.push(run);
      return Promise.resolve(run);
    },
  };

  const toPullRequestRecords = (): PullRequestRecord[] =>
    [...pullsMap.values()]
      .sort((a, b) => a.number - b.number)
      .map((pr) => {
        const syntheticCi: CheckRun[] = (options.ciChecks ?? []).map((ci, idx) => ({
          id: idx + 1,
          name: ci.name,
          appSlug: ci.appSlug ?? "github-actions",
          externalId: null,
          headSha: pr.headSha,
          status: ci.conclusion === null ? "in_progress" : "completed",
          conclusion: ci.conclusion,
        }));
        const reportedForHead: CheckRun[] = checkRunsList
          .filter((r) => r.headSha === pr.headSha)
          .map((r) => ({
            id: r.id,
            name: r.name,
            appSlug: r.appSlug ?? appSlug,
            externalId: r.externalId,
            headSha: r.headSha,
            status: r.status,
            conclusion: r.conclusion,
          }));
        return {
          number: pr.number,
          state: pr.state,
          merged: pr.merged,
          draft: pr.draft,
          headRef: pr.headRef,
          headSha: pr.headSha,
          headRepo: pr.headRepo,
          baseRef: pr.baseRef,
          baseSha: pr.baseSha,
          createdAt: `2026-12-18T00:00:${String(pr.number % 60).padStart(2, "0")}Z`,
          author: `${appSlug}[bot]`,
          stack: null,
          checkRuns: loaded([...syntheticCi, ...reportedForHead]),
          statuses: loaded({ state: "success", total: 0 }),
          reviews: loaded([]),
        };
      });

  return {
    publisher,
    checkReporter,
    pulls: () => [...pullsMap.values()].sort((a, b) => a.number - b.number),
    checkRuns: (headSha) =>
      headSha === undefined ? [...checkRunsList] : checkRunsList.filter((r) => r.headSha === headSha),
    stats: () => ({ findCalls, createCalls, updateCalls, getPullCalls, reportCalls }),
    setBranchTip: (branch, sha) => {
      branches.set(branch, sha);
    },
    mutatePull: (prNumber, patch) => {
      const existing = pullsMap.get(prNumber);
      if (existing === undefined) throw new Error(`PR #${String(prNumber)} does not exist`);
      pullsMap.set(prNumber, { ...existing, ...patch });
    },
    failNextPublish: (message) => {
      pendingPublishFailure = message;
    },
    failNextCheckReport: (message) => {
      pendingCheckReportFailure = message;
    },
    toPullRequestRecords,
  };
};
