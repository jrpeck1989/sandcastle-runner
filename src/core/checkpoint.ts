/**
 * Versioned checkpoint records and deterministic crash-recovery / resume logic.
 *
 * Every checkpoint binds to repository ID, ticket ID, branch, base/head SHAs,
 * policy digest, stage, round, run ID, and attempt. Any base drift, policy
 * digest change, or verified-head mismatch invalidates the checkpoint so stale
 * work is never silently reused.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import type { CheckOutcome } from "./check-outcome.ts";
import type { ResolvedRunnerConfig } from "./config-schema.ts";
import type { TicketId } from "./dependency-graph.ts";
import type { BlockReason } from "./implement-outcome.ts";
import { sha256Hex } from "./pinned-skills.ts";
import { describeValue, isNonNegativeInteger, isPositiveInteger, isRecord, shortSha } from "./primitives.ts";
import type {
  ApprovedReviewEvidence,
  ReviewFinding,
  ReviewRoundRecord,
} from "./review-verdict.ts";

export const CHECKPOINT_SCHEMA_VERSION = 1 as const;

export const CHECKPOINT_STAGES = [
  "claimed",
  "implemented",
  "verified",
  "reviewed",
  "fixed",
  "pr-copied",
  "published",
  "reported",
  "blocked",
] as const;
export type CheckpointStage = (typeof CHECKPOINT_STAGES)[number];

export interface ReviewCheckpointState {
  readonly reviewRound: number;
  readonly fixCyclesRun: number;
  readonly outstandingFindings: readonly ReviewFinding[];
  readonly allFindingIds: readonly string[];
  readonly rounds: readonly ReviewRoundRecord[];
  readonly lastFixResponse?: string;
  readonly approvedEvidence?: ApprovedReviewEvidence;
}

export interface CheckpointRecord {
  readonly schemaVersion: typeof CHECKPOINT_SCHEMA_VERSION;
  readonly repositoryId: string;
  readonly ticketId: TicketId;
  readonly branch: string;
  readonly baseBranch: string;
  /** Full 40-hex commit SHA of the selected base branch. */
  readonly baseSha: string;
  /** Full 40-hex commit SHA of the ticket branch, or null before commits exist. */
  readonly headSha: string | null;
  /** Deterministic SHA-256 hex digest of the effective delivery policy. */
  readonly policyDigest: string;
  readonly stage: CheckpointStage;
  /** 0 for initial implement/verify; 1..N for bounded review/fix rounds. */
  readonly round: number;
  readonly runId: string;
  readonly attempt: number;
  readonly updatedAt: string;
  readonly checkStatus?: CheckOutcome["status"];
  readonly newCommits?: number;
  readonly recoveryRef?: string;
  readonly blockReasons?: readonly BlockReason[];
  readonly reviewState?: ReviewCheckpointState;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PolicyDigestInput {
  readonly config: Pick<
    ResolvedRunnerConfig,
    "requireDistinctReviewer" | "maxFixCycles" | "maxReviewParseRetries" | "prCopyMode" | "roles" | "verifiedCapabilities"
  >;
  readonly checkCommand: string;
  readonly skillsCommit: string;
}

const canonicalRole = (role: ResolvedRunnerConfig["roles"]["implement"]) => ({
  role: role.role,
  harness: role.harness,
  modelId: role.modelId,
  underlyingModel: role.underlyingModel,
  credentialMode: role.credentialMode,
  effort: role.effort ?? null,
  limits: role.limits,
});

/** Computes a deterministic SHA-256 policy digest binding checkpoints to active config & pinned skills. */
export const computePolicyDigest = ({ config, checkCommand, skillsCommit }: PolicyDigestInput): string => {
  const payload = {
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    requireDistinctReviewer: config.requireDistinctReviewer,
    maxFixCycles: config.maxFixCycles,
    maxReviewParseRetries: config.maxReviewParseRetries,
    prCopyMode: config.prCopyMode,
    requireVerifiedModels: config.verifiedCapabilities.requireVerifiedModels,
    checkCommand,
    skillsCommit,
    roles: {
      implement: canonicalRole(config.roles.implement),
      review: canonicalRole(config.roles.review),
      fix: canonicalRole(config.roles.fix),
      "pr-writer": config.roles["pr-writer"] === undefined ? null : canonicalRole(config.roles["pr-writer"]),
    },
  };
  return sha256Hex(JSON.stringify(payload));
};

const SHA_40 = /^[0-9a-f]{40}$/;
const SHA_64 = /^[0-9a-f]{64}$/;
const CHECK_STATUSES = new Set<CheckOutcome["status"]>(["passed", "failed", "tampered", "timed-out", "not-run"]);

export type CheckpointParseResult =
  | { readonly ok: true; readonly record: CheckpointRecord }
  | { readonly ok: false; readonly reason: string };

/** Strictly validates a deserialised checkpoint object. */
export const parseCheckpointRecord = (raw: unknown): CheckpointParseResult => {
  if (!isRecord(raw)) {
    return { ok: false, reason: "checkpoint must be a JSON object" };
  }
  if (raw.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: `unsupported checkpoint schemaVersion "${String(raw.schemaVersion)}" (expected ${String(CHECKPOINT_SCHEMA_VERSION)})`,
    };
  }
  const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
  if (!nonEmptyString(raw.repositoryId)) return { ok: false, reason: "checkpoint repositoryId must be a non-empty string" };
  if (!nonEmptyString(raw.ticketId)) return { ok: false, reason: "checkpoint ticketId must be a non-empty string" };
  if (!nonEmptyString(raw.branch)) return { ok: false, reason: "checkpoint branch must be a non-empty string" };
  if (!nonEmptyString(raw.baseBranch)) return { ok: false, reason: "checkpoint baseBranch must be a non-empty string" };
  if (typeof raw.baseSha !== "string" || !SHA_40.test(raw.baseSha)) {
    return { ok: false, reason: "checkpoint baseSha must be a 40-hex commit SHA" };
  }
  if (raw.headSha !== null && (typeof raw.headSha !== "string" || !SHA_40.test(raw.headSha))) {
    return { ok: false, reason: "checkpoint headSha must be null or a 40-hex commit SHA" };
  }
  if (typeof raw.policyDigest !== "string" || !SHA_64.test(raw.policyDigest)) {
    return { ok: false, reason: "checkpoint policyDigest must be a 64-hex SHA-256 digest" };
  }
  if (typeof raw.stage !== "string" || !(CHECKPOINT_STAGES as readonly string[]).includes(raw.stage)) {
    return { ok: false, reason: `invalid checkpoint stage "${String(raw.stage)}"` };
  }
  if (!isNonNegativeInteger(raw.round)) {
    return { ok: false, reason: "checkpoint round must be a non-negative integer" };
  }
  if (!nonEmptyString(raw.runId)) return { ok: false, reason: "checkpoint runId must be a non-empty string" };
  if (!isPositiveInteger(raw.attempt)) {
    return { ok: false, reason: "checkpoint attempt must be a positive integer" };
  }
  if (!nonEmptyString(raw.updatedAt)) return { ok: false, reason: "checkpoint updatedAt must be a non-empty string" };

  let checkStatus: CheckOutcome["status"] | undefined;
  if (raw.checkStatus !== undefined) {
    if (typeof raw.checkStatus !== "string" || !CHECK_STATUSES.has(raw.checkStatus as CheckOutcome["status"])) {
      return { ok: false, reason: `invalid checkpoint checkStatus "${describeValue(raw.checkStatus)}"` };
    }
    checkStatus = raw.checkStatus as CheckOutcome["status"];
  }

  let newCommits: number | undefined;
  if (raw.newCommits !== undefined) {
    if (!isNonNegativeInteger(raw.newCommits)) {
      return { ok: false, reason: "checkpoint newCommits must be a non-negative integer" };
    }
    newCommits = raw.newCommits;
  }

  let recoveryRef: string | undefined;
  if (raw.recoveryRef !== undefined) {
    if (!nonEmptyString(raw.recoveryRef)) {
      return { ok: false, reason: "checkpoint recoveryRef must be a non-empty string when present" };
    }
    recoveryRef = raw.recoveryRef;
  }

  let blockReasons: BlockReason[] | undefined;
  if (raw.blockReasons !== undefined) {
    if (!Array.isArray(raw.blockReasons)) {
      return { ok: false, reason: "checkpoint blockReasons must be an array when present" };
    }
    blockReasons = [];
    for (const item of raw.blockReasons) {
      if (!isRecord(item) || typeof item.code !== "string" || typeof item.detail !== "string") {
        return { ok: false, reason: "each checkpoint blockReason must have string code and detail" };
      }
      blockReasons.push({ code: item.code as BlockReason["code"], detail: item.detail });
    }
  }

  let reviewState: ReviewCheckpointState | undefined;
  if (raw.reviewState !== undefined) {
    if (!isRecord(raw.reviewState)) {
      return { ok: false, reason: "checkpoint reviewState must be an object when present" };
    }
    if (!isNonNegativeInteger(raw.reviewState.reviewRound) || !isNonNegativeInteger(raw.reviewState.fixCyclesRun)) {
      return { ok: false, reason: "checkpoint reviewState requires non-negative integer reviewRound and fixCyclesRun" };
    }
    if (
      !Array.isArray(raw.reviewState.outstandingFindings) ||
      !Array.isArray(raw.reviewState.allFindingIds) ||
      !Array.isArray(raw.reviewState.rounds)
    ) {
      return { ok: false, reason: "checkpoint reviewState requires outstandingFindings, allFindingIds, and rounds arrays" };
    }
    if (
      raw.reviewState.lastFixResponse !== undefined &&
      typeof raw.reviewState.lastFixResponse !== "string"
    ) {
      return { ok: false, reason: "checkpoint reviewState.lastFixResponse must be a string when present" };
    }
    if (
      raw.reviewState.approvedEvidence !== undefined &&
      !isRecord(raw.reviewState.approvedEvidence)
    ) {
      return { ok: false, reason: "checkpoint reviewState.approvedEvidence must be an object when present" };
    }
    reviewState = raw.reviewState as unknown as ReviewCheckpointState;
  }

  let metadata: Readonly<Record<string, unknown>> | undefined;
  if (raw.metadata !== undefined) {
    if (!isRecord(raw.metadata)) {
      return { ok: false, reason: "checkpoint metadata must be an object when present" };
    }
    metadata = raw.metadata;
  }

  return {
    ok: true,
    record: {
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      repositoryId: raw.repositoryId,
      ticketId: raw.ticketId,
      branch: raw.branch,
      baseBranch: raw.baseBranch,
      baseSha: raw.baseSha,
      headSha: raw.headSha,
      policyDigest: raw.policyDigest,
      stage: raw.stage as CheckpointStage,
      round: raw.round,
      runId: raw.runId,
      attempt: raw.attempt,
      updatedAt: raw.updatedAt,
      ...(checkStatus !== undefined ? { checkStatus } : {}),
      ...(newCommits !== undefined ? { newCommits } : {}),
      ...(recoveryRef !== undefined ? { recoveryRef } : {}),
      ...(blockReasons !== undefined ? { blockReasons } : {}),
      ...(reviewState !== undefined ? { reviewState } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    },
  };
};

export interface CheckpointBinding {
  readonly repositoryId: string;
  readonly ticketId: TicketId;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly policyDigest: string;
  /** Current remote branch head SHA, or null if the branch does not exist remotely yet. */
  readonly remoteHeadSha: string | null;
}

export type CheckpointInvalidationCode =
  | "repository-mismatch"
  | "ticket-mismatch"
  | "base-drift"
  | "policy-mismatch"
  | "head-mismatch";

export type CheckpointResumeDecision =
  | { readonly status: "none" }
  | {
      readonly status: "resume";
      readonly checkpoint: CheckpointRecord;
      readonly nextAttempt: number;
      /** True when the implementer already produced the exact commits and need not run again. */
      readonly skipImplement: boolean;
      /** True when verification already passed on the exact remote head SHA. */
      readonly skipVerify: boolean;
    }
  | {
      readonly status: "invalidate";
      readonly reasonCode: CheckpointInvalidationCode;
      readonly detail: string;
      readonly checkpoint: CheckpointRecord;
    };

/**
 * Evaluates whether a persisted checkpoint can be safely resumed or must be
 * invalidated due to repository, ticket, base-branch, policy, or head drift.
 */
export const evaluateCheckpointResume = (
  checkpoint: CheckpointRecord | null,
  expected: CheckpointBinding,
): CheckpointResumeDecision => {
  if (checkpoint === null) return { status: "none" };

  if (checkpoint.repositoryId !== expected.repositoryId) {
    return {
      status: "invalidate",
      reasonCode: "repository-mismatch",
      detail: `checkpoint belongs to repository "${checkpoint.repositoryId}", not "${expected.repositoryId}"`,
      checkpoint,
    };
  }
  if (checkpoint.ticketId !== expected.ticketId) {
    return {
      status: "invalidate",
      reasonCode: "ticket-mismatch",
      detail: `checkpoint belongs to ticket "${checkpoint.ticketId}", not "${expected.ticketId}"`,
      checkpoint,
    };
  }
  if (checkpoint.baseBranch !== expected.baseBranch || checkpoint.baseSha !== expected.baseSha) {
    return {
      status: "invalidate",
      reasonCode: "base-drift",
      detail: `checkpoint base ${checkpoint.baseBranch}@${shortSha(checkpoint.baseSha)} drifted to ${expected.baseBranch}@${shortSha(expected.baseSha)}`,
      checkpoint,
    };
  }
  if (checkpoint.policyDigest !== expected.policyDigest) {
    return {
      status: "invalidate",
      reasonCode: "policy-mismatch",
      detail: "checkpoint policy digest no longer matches the current runner policy/configuration",
      checkpoint,
    };
  }

  const nextAttempt = checkpoint.attempt + 1;

  if (checkpoint.stage === "reviewed" && checkpoint.headSha !== null) {
    if (expected.remoteHeadSha !== null && expected.remoteHeadSha !== checkpoint.headSha) {
      return {
        status: "invalidate",
        reasonCode: "head-mismatch",
        detail: `remote branch head ${shortSha(expected.remoteHeadSha)} differs from reviewed checkpoint head ${shortSha(checkpoint.headSha)}`,
        checkpoint,
      };
    }
    if (expected.remoteHeadSha === checkpoint.headSha) {
      return {
        status: "resume",
        checkpoint,
        nextAttempt,
        skipImplement: true,
        skipVerify: true,
      };
    }
    return {
      status: "resume",
      checkpoint,
      nextAttempt,
      skipImplement: true,
      skipVerify: false,
    };
  }

  if (checkpoint.stage === "fixed" && checkpoint.headSha !== null) {
    if (checkpoint.checkStatus === "passed") {
      if (expected.remoteHeadSha !== null && expected.remoteHeadSha !== checkpoint.headSha) {
        return {
          status: "invalidate",
          reasonCode: "head-mismatch",
          detail: `remote branch head ${shortSha(expected.remoteHeadSha)} differs from verified fix checkpoint head ${shortSha(checkpoint.headSha)}`,
          checkpoint,
        };
      }
      if (expected.remoteHeadSha === checkpoint.headSha) {
        return {
          status: "resume",
          checkpoint,
          nextAttempt,
          skipImplement: true,
          skipVerify: true,
        };
      }
    }
    return {
      status: "resume",
      checkpoint,
      nextAttempt,
      skipImplement: true,
      skipVerify: false,
    };
  }

  if (checkpoint.stage === "verified" && checkpoint.checkStatus === "passed" && checkpoint.headSha !== null) {
    if (expected.remoteHeadSha !== null && expected.remoteHeadSha !== checkpoint.headSha) {
      return {
        status: "invalidate",
        reasonCode: "head-mismatch",
        detail: `remote branch head ${shortSha(expected.remoteHeadSha)} differs from verified checkpoint head ${shortSha(checkpoint.headSha)}`,
        checkpoint,
      };
    }
    if (expected.remoteHeadSha === checkpoint.headSha) {
      return {
        status: "resume",
        checkpoint,
        nextAttempt,
        skipImplement: true,
        skipVerify: true,
      };
    }
    // Verified head is not yet on the remote (e.g. crash before push completed): re-verify & publish without re-running implementer.
    return {
      status: "resume",
      checkpoint,
      nextAttempt,
      skipImplement: true,
      skipVerify: false,
    };
  }

  if (checkpoint.stage === "implemented" && checkpoint.headSha !== null) {
    return {
      status: "resume",
      checkpoint,
      nextAttempt,
      skipImplement: true,
      skipVerify: false,
    };
  }

  return {
    status: "resume",
    checkpoint,
    nextAttempt,
    skipImplement: false,
    skipVerify: false,
  };
};

/** Pure port for reading and writing versioned checkpoints. */
export interface CheckpointStore {
  load(repositoryId: string, ticketId: TicketId): Promise<CheckpointRecord | null>;
  save(record: CheckpointRecord): Promise<void>;
  clear(repositoryId: string, ticketId: TicketId): Promise<void>;
}

/** Pure in-memory `CheckpointStore` for unit tests and simulations. */
export const createInMemoryCheckpointStore = (): CheckpointStore & {
  readonly snapshot: () => ReadonlyMap<string, CheckpointRecord>;
} => {
  const map = new Map<string, CheckpointRecord>();
  const keyOf = (repositoryId: string, ticketId: TicketId): string => `${repositoryId}::${ticketId}`;
  return {
    load: (repositoryId, ticketId) => Promise.resolve(map.get(keyOf(repositoryId, ticketId)) ?? null),
    save: (record) => {
      map.set(keyOf(record.repositoryId, record.ticketId), record);
      return Promise.resolve();
    },
    clear: (repositoryId, ticketId) => {
      map.delete(keyOf(repositoryId, ticketId));
      return Promise.resolve();
    },
    snapshot: () => new Map(map),
  };
};
