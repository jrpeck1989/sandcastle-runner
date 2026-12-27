/**
 * Pluggable `IssueTracker` port and tracker-agnostic domain types.
 *
 * Separates tracker-specific I/O semantics (`github-issues`, `linear`,
 * `local-markdown`) from pure queue selection, eligibility, dependency
 * ordering, and stack resolution in `queue-preview.ts`. Pure.
 */
import type { ResolvedRunnerConfig, StackMode, TicketFilter, TrackerConfig, TrackerType } from "./config-schema.ts";
import type { DependencyList, GraphTicket, TicketId, TicketState } from "./dependency-graph.ts";
import {
  DEFAULT_BRANCH_PREFIX,
  type ApprovalConfig,
  type Evidence,
  type NativeStack,
  type PullRequestRecord,
} from "./pull-evidence.ts";

export const TICKET_STAGES = ["implementing", "reviewing", "awaiting-human", "fixing", "blocked"] as const;
export type TicketStage = (typeof TICKET_STAGES)[number];

/** Stages indicating a runner currently owns the ticket. */
export const ACTIVE_TICKET_STAGES: readonly TicketStage[] = ["implementing", "reviewing", "fixing"];

/** Configurable label vocabulary used to identify queued, ready, and staged tickets. */
export interface LabelVocabulary {
  readonly run: string;
  readonly implementing: string;
  readonly reviewing: string;
  readonly awaitingHuman: string;
  readonly fixing: string;
  readonly blocked: string;
  readonly readyForAgent: string;
  readonly readyForHuman: string;
  readonly notReady: readonly string[];
}

export const DEFAULT_LABEL_PREFIX = "factory";
export const DEFAULT_NOT_READY_LABELS: readonly string[] = ["needs-triage", "needs-info", "wontfix"];
export const DEFAULT_APPROVAL_CHECK_NAME = "factory/independent-review";

const readLabelOverride = (labels: Readonly<Record<string, string>> | undefined, ...keys: string[]): string | undefined => {
  if (labels === undefined) return undefined;
  for (const key of keys) {
    const value = labels[key];
    if (value !== undefined && value.trim() !== "") return value.trim();
  }
  return undefined;
};

const normalizeLabelPrefix = (raw: string | undefined): string => {
  const cleaned = raw?.trim().replace(/:+$/, "") ?? "";
  return cleaned === "" ? DEFAULT_LABEL_PREFIX : cleaned;
};

/** Resolves a complete label vocabulary from optional `tracker.labelPrefix` and `tracker.labels` overrides. */
export const resolveLabelVocabulary = (config?: Pick<TrackerConfig, "labelPrefix" | "labels">): LabelVocabulary => {
  const prefix = normalizeLabelPrefix(config?.labelPrefix);
  const overrides = config?.labels;
  const notReadyRaw = readLabelOverride(overrides, "notReady", "not-ready");
  const notReady =
    notReadyRaw === undefined
      ? [...DEFAULT_NOT_READY_LABELS]
      : notReadyRaw
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item !== "");

  return {
    run: readLabelOverride(overrides, "run") ?? `${prefix}:run`,
    implementing: readLabelOverride(overrides, "implementing") ?? `${prefix}:implementing`,
    reviewing: readLabelOverride(overrides, "reviewing") ?? `${prefix}:reviewing`,
    awaitingHuman: readLabelOverride(overrides, "awaitingHuman", "awaiting-human") ?? `${prefix}:awaiting-human`,
    fixing: readLabelOverride(overrides, "fixing") ?? `${prefix}:fixing`,
    blocked: readLabelOverride(overrides, "blocked") ?? `${prefix}:blocked`,
    readyForAgent: readLabelOverride(overrides, "readyForAgent", "ready-for-agent") ?? "ready-for-agent",
    readyForHuman: readLabelOverride(overrides, "readyForHuman", "ready-for-human") ?? "ready-for-human",
    notReady,
  };
};

/** Resolves the completion/done label name (used by label-driven trackers such as Linear). */
export const resolveDoneLabel = (config?: Pick<TrackerConfig, "labelPrefix" | "labels">): string => {
  const prefix = normalizeLabelPrefix(config?.labelPrefix);
  return readLabelOverride(config?.labels, "done") ?? `${prefix}:done`;
};

export const stageLabelFor = (stage: TicketStage, vocabulary: LabelVocabulary): string => {
  switch (stage) {
    case "implementing":
      return vocabulary.implementing;
    case "reviewing":
      return vocabulary.reviewing;
    case "awaiting-human":
      return vocabulary.awaitingHuman;
    case "fixing":
      return vocabulary.fixing;
    case "blocked":
      return vocabulary.blocked;
  }
};

export const stageLabelsOf = (vocabulary: LabelVocabulary): readonly string[] => [
  vocabulary.implementing,
  vocabulary.reviewing,
  vocabulary.awaitingHuman,
  vocabulary.fixing,
  vocabulary.blocked,
];

export const trackedLabelsOf = (vocabulary: LabelVocabulary): readonly string[] => [
  vocabulary.run,
  ...stageLabelsOf(vocabulary),
];

export const stagesOfLabels = (labels: readonly string[], vocabulary: LabelVocabulary): TicketStage[] =>
  TICKET_STAGES.filter((stage) => labels.includes(stageLabelFor(stage, vocabulary)));

export interface StageLabelTransitionPlan {
  readonly changed: boolean;
  readonly addedLabels: readonly string[];
  readonly removedLabels: readonly string[];
  readonly nextLabels: readonly string[];
}

/**
 * Pure planner for idempotent stage label updates. Removes any other stage
 * labels and adds the target stage label only when not already present.
 */
export const planStageLabelTransition = (
  currentLabels: readonly string[],
  targetStage: TicketStage | null,
  vocabulary: LabelVocabulary,
): StageLabelTransitionPlan => {
  const allStageLabels = new Set(stageLabelsOf(vocabulary));
  const targetLabel = targetStage === null ? null : stageLabelFor(targetStage, vocabulary);

  const removedLabels: string[] = [];
  const nextLabels: string[] = [];
  let hasTarget = false;

  for (const label of currentLabels) {
    if (allStageLabels.has(label)) {
      if (targetLabel !== null && label === targetLabel) {
        if (!hasTarget) {
          nextLabels.push(label);
          hasTarget = true;
        }
      } else if (!removedLabels.includes(label)) {
        removedLabels.push(label);
      }
    } else {
      nextLabels.push(label);
    }
  }

  const addedLabels: string[] = [];
  if (targetLabel !== null && !hasTarget) {
    addedLabels.push(targetLabel);
    nextLabels.push(targetLabel);
  }

  return {
    changed: addedLabels.length > 0 || removedLabels.length > 0,
    addedLabels,
    removedLabels,
    nextLabels,
  };
};

export interface TicketComment {
  readonly id?: string;
  readonly author: string;
  readonly authorIsBot: boolean;
  /** Repository/workspace trust association, such as OWNER, MEMBER, COLLABORATOR, or NONE. */
  readonly association: string;
  readonly body: string;
  readonly createdAt: string;
}

const TRUSTED_COMMENT_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * Keeps only comments written by trusted humans with non-empty bodies, sorted oldest first.
 * Bot comments and untrusted public comments are filtered out.
 */
export const filterTrustedComments = (comments: readonly TicketComment[]): TicketComment[] =>
  comments
    .filter((comment) => !comment.authorIsBot && TRUSTED_COMMENT_ASSOCIATIONS.has(comment.association) && comment.body.trim() !== "")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

export interface ParentSpec {
  readonly id: TicketId;
  readonly displayId: string;
  readonly title: string;
  readonly body: string;
}

export interface TrackedTicket extends GraphTicket {
  readonly id: TicketId;
  readonly displayId: string;
  readonly title: string;
  readonly state: TicketState;
  /**
   * The tracker's own workflow state type (for example Linear's `completed` or
   * `canceled`), when it has one. `state` alone cannot tell those two apart.
   */
  readonly nativeStateType?: string;
  readonly labels: readonly string[];
  /** Parent ticket ID, or null when the ticket has no parent specification. */
  readonly parentId: TicketId | null;
  /** Number of child/sub-issues. Any positive count marks the ticket as a parent specification. */
  readonly subIssueCount: number;
  readonly body: string;
  readonly blockedBy: DependencyList;
  readonly blocking: DependencyList;
  /** Optional branch name associated with this ticket (useful for lightweight non-PR trackers). */
  readonly branchName?: string | null;
  /** Optional head commit SHA for `branchName` when known by a lightweight tracker. */
  readonly branchSha?: string | null;
  readonly url?: string | null;
}

/** Explicit lookup of a single requested ticket by ID. */
export interface ExplicitTicketLookup {
  readonly id: TicketId;
  readonly displayId: string;
  readonly status: "found" | "not-found" | "not-a-ticket";
  readonly detail?: string;
}

export interface QueuePolicy {
  readonly ticketFilter: TicketFilter;
  readonly stackMode: StackMode;
  readonly maxStacks: number;
  readonly maxPullsPerStack: number;
  readonly branchPrefix: string;
  readonly labels: LabelVocabulary;
  readonly approval: ApprovalConfig;
  /**
   * Optional lightweight branch stacking mode for trackers without GitHub PR evidence.
   * When true and `stackMode === "branch"`, an open blocker carrying an unblock label
   * (defaulting to `labels.awaitingHuman`) unblocks dependants onto its branch.
   */
  readonly lightweightStack?: boolean;
  /** Labels that unblock dependants in lightweight stack mode. Defaults to `[labels.awaitingHuman]`. */
  readonly lightweightUnblockLabels?: readonly string[];
}

export const DEFAULT_QUEUE_POLICY: QueuePolicy = {
  ticketFilter: "leaf",
  stackMode: "branch",
  maxStacks: 3,
  maxPullsPerStack: 5,
  branchPrefix: DEFAULT_BRANCH_PREFIX,
  labels: resolveLabelVocabulary(),
  approval: { checkName: DEFAULT_APPROVAL_CHECK_NAME, appSlug: null, required: true },
};

export interface QueuePolicyOverrides {
  readonly ticketFilter?: TicketFilter;
  readonly stackMode?: StackMode;
  readonly maxStacks?: number;
  readonly maxPullsPerStack?: number;
  readonly branchPrefix?: string;
  readonly labels?: LabelVocabulary;
  readonly approval?: Partial<ApprovalConfig>;
  readonly lightweightStack?: boolean;
  readonly lightweightUnblockLabels?: readonly string[];
}

/** Builds a `QueuePolicy` from validated runner configuration plus optional runtime overrides. */
export const queuePolicyFromConfig = (
  config: Pick<ResolvedRunnerConfig, "tracker" | "stack">,
  overrides: QueuePolicyOverrides = {},
): QueuePolicy => {
  const baseLabels = resolveLabelVocabulary(config.tracker);
  const approval: ApprovalConfig = {
    checkName: overrides.approval?.checkName ?? DEFAULT_APPROVAL_CHECK_NAME,
    appSlug: overrides.approval?.appSlug ?? null,
    required: overrides.approval?.required ?? true,
    ...(overrides.approval?.missingAppHint !== undefined
      ? { missingAppHint: overrides.approval.missingAppHint }
      : {}),
  };
  const lightweightStack = overrides.lightweightStack ?? config.tracker.lightweightStack;
  return {
    ticketFilter: overrides.ticketFilter ?? config.tracker.ticketFilter,
    stackMode: overrides.stackMode ?? config.stack.mode,
    maxStacks: overrides.maxStacks ?? config.stack.maxStacks,
    maxPullsPerStack: overrides.maxPullsPerStack ?? config.stack.maxPullsPerStack,
    branchPrefix: overrides.branchPrefix ?? DEFAULT_BRANCH_PREFIX,
    labels: overrides.labels ?? baseLabels,
    approval,
    ...(lightweightStack !== undefined ? { lightweightStack } : {}),
    ...(overrides.lightweightUnblockLabels !== undefined
      ? { lightweightUnblockLabels: overrides.lightweightUnblockLabels }
      : {}),
  };
};

/** What the code host reports about runner PRs, whichever tracker holds the tickets. */
export interface PullEvidence {
  /** Repository (`owner/name`) that `pulls` were read from. Omit it when the tracker's `scope` is that repository. */
  readonly repository?: string;
  readonly defaultBranch: Evidence<{ readonly name: string; readonly sha: string }>;
  readonly pulls: Evidence<readonly PullRequestRecord[]>;
  readonly stacks: Evidence<readonly NativeStack[]>;
}

export interface QueueSnapshot extends PullEvidence {
  readonly trackerType: TrackerType;
  /** Repository slug (`owner/name`), team key, or local directory scope. */
  readonly scope: string;
  readonly tickets: readonly TrackedTicket[];
  readonly explicit: ExplicitTicketLookup | null;
  readonly policy: QueuePolicy;
}

/** The part of a snapshot that describes pull requests. It needs no tracker. */
export type PullSnapshot = PullEvidence & Pick<QueueSnapshot, "scope" | "policy">;

/** The repository a runner PR must come from, in lower case. Any other PR is a fork's and is ignored. */
export const pullRepositoryOf = (snapshot: Pick<PullSnapshot, "scope" | "repository">): string =>
  (snapshot.repository ?? snapshot.scope).toLowerCase();

export interface ReadQueueSnapshotOptions {
  /** Optional single ticket ID to explain (for example `"42"`, `"#42"`, or `"PROJ-42"`). */
  readonly explicitTicketId?: TicketId | null;
  /** Optional target ticket ID subset (for targeted queue runs in Linear/local trackers). */
  readonly targetTicketIds?: readonly TicketId[];
  readonly policy?: QueuePolicy;
}

export interface StageTransitionResult {
  readonly ticketId: TicketId;
  readonly stage: TicketStage | null;
  readonly changed: boolean;
  readonly addedLabels: readonly string[];
  readonly removedLabels: readonly string[];
}

export interface HandoverPostResult {
  readonly ticketId: TicketId;
  readonly commentId?: string;
  readonly url?: string;
}

export interface PullRequestLinkInput {
  readonly url: string;
  readonly title?: string;
}

export interface PullRequestLinkResult {
  readonly ticketId: TicketId;
  readonly linked: boolean;
  readonly attachmentId?: string;
  readonly url?: string;
}

export interface MarkDoneResult {
  readonly ticketId: TicketId;
  readonly changed: boolean;
  readonly addedLabels: readonly string[];
  readonly removedLabels: readonly string[];
}

/**
 * Strictly read-only `IssueTracker` surface used by `preview` and pre-claim inspection.
 * Structurally incapable of mutating remote tracker state.
 */
export interface ReadOnlyIssueTracker {
  readonly trackerType: TrackerType;
  readQueueSnapshot(options?: ReadQueueSnapshotOptions): Promise<QueueSnapshot>;
  readComments(ticketId: TicketId): Promise<readonly TicketComment[]>;
  readParentSpec(parentId: TicketId): Promise<ParentSpec | null>;
}

/** Mutation surface of an `IssueTracker` (claim/stage transitions, PR links, and handoff comments). */
export interface IssueTrackerWriter {
  setStage(ticketId: TicketId, stage: TicketStage | null): Promise<StageTransitionResult>;
  postHandover(ticketId: TicketId, body: string): Promise<HandoverPostResult>;
  /**
   * Idempotently links an open pull request URL onto the ticket when the tracker
   * needs explicit linking (for example Linear attachments). Trackers that do
   * not require explicit linking implement this as a zero-mutation no-op.
   */
  linkPullRequest(ticketId: TicketId, pull: PullRequestLinkInput): Promise<PullRequestLinkResult>;
  /**
   * Atomically reconciles a completed ticket to the tracker's configured `done`
   * label (for label-driven trackers such as Linear) without mutating native
   * workflow states. Trackers that close issues natively implement this as a
   * zero-mutation no-op.
   */
  markDone(ticketId: TicketId): Promise<MarkDoneResult>;
}

/** Full pluggable issue tracker port combining read and write operations. */
export interface IssueTracker extends ReadOnlyIssueTracker, IssueTrackerWriter {}
