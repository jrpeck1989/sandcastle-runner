/**
 * Pure port interfaces for `Clock`, `Notifier`, and `GitHost` (recovery branch
 * preservation and future PR/check publication boundaries).
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import type { CheckpointInvalidationCode, CheckpointStage } from "./checkpoint.ts";
import type { TicketId } from "./dependency-graph.ts";
import type { HarnessId } from "./harness-registry.ts";
import type { BlockReason } from "./implement-outcome.ts";

export interface Clock {
  now(): Date;
  nowIso(): string;
  nowMs(): number;
}

export const systemClock = (): Clock => ({
  now: () => new Date(),
  nowIso: () => new Date().toISOString(),
  nowMs: () => Date.now(),
});

export const fixedClock = (isoTimestamp: string): Clock => {
  const ms = Date.parse(isoTimestamp);
  return {
    now: () => new Date(ms),
    nowIso: () => new Date(ms).toISOString(),
    nowMs: () => ms,
  };
};

export type NotificationEvent =
  | {
      readonly type: "run-started";
      readonly repositoryId: string;
      readonly ticketId: TicketId;
      readonly branch: string;
      readonly runId: string;
      readonly attempt: number;
      readonly timestamp: string;
    }
  | {
      readonly type: "checkpoint-resumed";
      readonly repositoryId: string;
      readonly ticketId: TicketId;
      readonly stage: CheckpointStage;
      readonly attempt: number;
      readonly skipImplement: boolean;
      readonly skipVerify: boolean;
      readonly runId: string;
      readonly timestamp: string;
    }
  | {
      readonly type: "checkpoint-invalidated";
      readonly repositoryId: string;
      readonly ticketId: TicketId;
      readonly reasonCode: CheckpointInvalidationCode;
      readonly detail: string;
      readonly runId: string;
      readonly timestamp: string;
    }
  | {
      readonly type: "ready-for-review";
      readonly repositoryId: string;
      readonly ticketId: TicketId;
      readonly branch: string;
      readonly headSha: string;
      readonly runId: string;
      readonly timestamp: string;
    }
  | {
      readonly type: "approved";
      readonly repositoryId: string;
      readonly ticketId: TicketId;
      readonly branch: string;
      readonly baseBranch: string;
      readonly baseSha: string;
      readonly headSha: string;
      readonly fixCyclesRun: number;
      readonly reviewerHarness: HarnessId;
      readonly reviewerModelId: string;
      readonly runId: string;
      readonly timestamp: string;
    }
  | {
      readonly type: "blocked";
      readonly repositoryId: string;
      readonly ticketId: TicketId;
      readonly displayId: string;
      readonly branch: string;
      readonly headSha: string | null;
      readonly recoveryRef?: string;
      readonly reasons: readonly BlockReason[];
      readonly runId: string;
      readonly runUrl?: string;
      readonly timestamp: string;
    }
  | {
      readonly type: "refused";
      readonly repositoryId: string;
      readonly ticketId: TicketId;
      readonly stage: string;
      readonly reasons: readonly string[];
      readonly runId: string;
      readonly timestamp: string;
    }
  | {
      readonly type: "pr-published";
      readonly repositoryId: string;
      readonly ticketId: TicketId;
      readonly displayId: string;
      readonly branch: string;
      readonly baseBranch: string;
      readonly baseSha: string;
      readonly headSha: string;
      readonly prNumber: number;
      readonly prUrl: string;
      readonly action: "created" | "updated" | "reused";
      readonly runId: string;
      readonly runUrl?: string;
      readonly timestamp: string;
    }
  | {
      readonly type: "check-reported";
      readonly repositoryId: string;
      readonly ticketId: TicketId;
      readonly prNumber: number;
      readonly checkName: string;
      readonly externalId: string;
      readonly headSha: string;
      readonly checkRunId: number;
      readonly runId: string;
      readonly timestamp: string;
    }
  | {
      readonly type: "check-report-failed";
      readonly repositoryId: string;
      readonly ticketId: TicketId;
      readonly prNumber: number;
      readonly checkName: string;
      readonly headSha: string;
      readonly code: string;
      readonly detail: string;
      readonly runId: string;
      readonly timestamp: string;
    };

export interface Notifier {
  notify(event: NotificationEvent): Promise<void>;
}

export const noopNotifier: Notifier = {
  notify: () => Promise.resolve(),
};

export const createRecordingNotifier = (): Notifier & { readonly events: readonly NotificationEvent[] } => {
  const events: NotificationEvent[] = [];
  return {
    events,
    notify: (event) => {
      events.push(event);
      return Promise.resolve();
    },
  };
};

export interface SaveRecoveryBranchInput {
  readonly sourceBranch: string;
  readonly recoveryBranch: string;
  readonly commitSha: string;
  readonly defaultBranch: string;
}

export type SaveRecoveryBranchResult =
  | { readonly ok: true; readonly recoveryRef: string }
  | { readonly ok: false; readonly detail: string };

export interface PublishedPullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly draft: boolean;
  readonly title: string;
  readonly body: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly headRepo: string | null;
  readonly baseRef: string;
  readonly baseSha: string;
}

export interface CreatePullRequestInput {
  readonly title: string;
  readonly body: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly draft?: boolean;
}

export interface UpdatePullRequestInput {
  readonly title: string;
  readonly body: string;
}

export interface RemoteBranchRef {
  readonly branch: string;
  readonly sha: string;
}

/**
 * Narrow Publish authority port (Contents + Pull Requests + Issues scope).
 * Structurally incapable of writing Checks.
 */
export interface GitHostPublisher {
  findOpenPullRequests(headBranch: string): Promise<readonly PublishedPullRequest[]>;
  createPullRequest(input: CreatePullRequestInput): Promise<PublishedPullRequest>;
  updatePullRequest(prNumber: number, input: UpdatePullRequestInput): Promise<PublishedPullRequest>;
  /** Optional remote branch tip lookup for standalone Publish jobs without a local clone. */
  verifyRemoteBranch?(branch: string): Promise<RemoteBranchRef | null>;
  /** Optional ancestry check (`baseSha` is an ancestor of `headSha`) for standalone Publish jobs. */
  isAncestor?(baseSha: string, headSha: string): Promise<boolean>;
}

export interface CheckRunOutput {
  readonly title: string;
  readonly summary: string;
  readonly text?: string;
}

export interface ReportReviewCheckInput {
  readonly name: string;
  readonly headSha: string;
  /** Bound to `pr-<number>:<baseSha>` so stale approvals after base drift cannot unblock dependants. */
  readonly externalId: string;
  readonly status: "completed";
  readonly conclusion: "success" | "failure" | "neutral";
  readonly output: CheckRunOutput;
}

export interface ReportedCheckRun {
  readonly id: number;
  readonly name: string;
  readonly headSha: string;
  readonly externalId: string | null;
  readonly status: string;
  readonly conclusion: string | null;
  readonly url?: string;
  readonly appSlug?: string | null;
}

/**
 * Narrow Report authority port (Checks-write-only + PR read scope).
 * Structurally incapable of creating/updating PRs, pushing branches, or editing issues.
 */
export interface GitHostCheckReporter {
  getPullRequest(prNumber: number): Promise<PublishedPullRequest | null>;
  reportReviewCheck(input: ReportReviewCheckInput): Promise<ReportedCheckRun>;
}

/**
 * Narrow `GitHost` port for safe, non-force remote branch recovery, with
 * optional separate `publisher` and `checkReporter` authority boundaries.
 */
export interface GitHost {
  /**
   * Preserves partial or rejected commits under a unique, non-force recovery
   * branch without ever overwriting an existing branch or touching the default
   * branch.
   */
  saveRecoveryBranch(input: SaveRecoveryBranchInput): Promise<SaveRecoveryBranchResult>;
  readonly publisher?: GitHostPublisher;
  readonly checkReporter?: GitHostCheckReporter;
}

const sanitizeRefSegment = (value: string): string =>
  value
    .replaceAll("/", "-")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^-+|-+$/g, "") || "ref";

/** Builds a unique, non-force recovery branch name that never collides with the default branch. */
export const buildRecoveryBranchName = (branch: string, reason: string, token: string): string =>
  `factory/recovery/${sanitizeRefSegment(branch)}/${sanitizeRefSegment(reason)}-${sanitizeRefSegment(token)}`;
