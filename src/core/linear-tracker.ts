/**
 * Pure Linear issue-tracker domain semantics.
 *
 * Encapsulates Linear status precedence (`done` overrides stuck stage labels),
 * fail-closed done-mutation protection, merged-PR reconciliation rules, parent
 * description truncation, and team-key/identifier helpers with zero I/O and
 * zero hardcoded team keys.
 */
import { compareTicketIds, type TicketId, type TicketState } from "./dependency-graph.ts";
import {
  planStageLabelTransition,
  pullRepositoryOf,
  resolveDoneLabel,
  stagesOfLabels,
  type IssueTrackerWriter,
  type LabelVocabulary,
  type MarkDoneResult,
  type PullRequestLinkInput,
  type QueuePolicy,
  type QueueSnapshot,
  type ReadOnlyIssueTracker,
  type ReadQueueSnapshotOptions,
  type StageLabelTransitionPlan,
  type TicketStage,
  type TrackedTicket,
} from "./issue-tracker.ts";
import { ticketIdOfBranch, type PullRequestRecord } from "./pull-evidence.ts";

/**
 * Parent specs provide background context rather than the child's scope.
 * Keep them whole up to 20,000 characters and truncate beyond that; child
 * descriptions are never truncated.
 */
export const MAX_PARENT_DESCRIPTION_CHARS = 20_000;

/** Linear's AttachmentCreateInput title maximum length. */
export const MAX_LINEAR_ATTACHMENT_TITLE_CHARS = 2_048;

export const DEFAULT_LINEAR_LABEL_COLOR = "#5e6ad2";

const TEAM_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,15}$/;
const PREFIXED_IDENTIFIER_PATTERN = /^([A-Za-z][A-Za-z0-9_-]{0,15})-[0-9]+$/;

/** Validates and normalises a Linear team key without hardcoding any default key. */
export const normalizeLinearTeamKey = (raw: string): string => {
  const trimmed = raw.trim();
  if (!TEAM_KEY_PATTERN.test(trimmed)) {
    throw new Error(`Invalid Linear team key "${raw}". Expected an alphanumeric key such as "ENG".`);
  }
  return trimmed;
};

/** Extracts the team key prefix from a Linear identifier such as `"ENG-42"`, or null if absent. */
export const inferTeamKeyFromTicketId = (ticketId: TicketId): string | null => {
  const match = PREFIXED_IDENTIFIER_PATTERN.exec(ticketId.trim());
  return match?.[1] ?? null;
};

export interface LinearTeamSummary {
  readonly id: string;
  readonly key: string;
}

/**
 * Resolves the sole team of a single-team Linear workspace, or fails closed
 * when zero or multiple teams exist so queue discovery never scans the wrong team.
 */
export const resolveSingleLinearTeam = (
  teams: readonly LinearTeamSummary[],
): LinearTeamSummary => {
  const unique: LinearTeamSummary[] = [];
  const seenIds = new Set<string>();
  for (const team of teams) {
    const id = team.id.trim();
    const key = team.key.trim();
    if (id !== "" && seenIds.has(id)) continue;
    if (id !== "") seenIds.add(id);
    unique.push({ id, key });
  }

  if (unique.length === 0) {
    throw new Error(
      "No Linear teams were found in this workspace. Verify LINEAR_API_KEY permissions or set tracker.teamKey.",
    );
  }

  if (unique.length > 1) {
    const availableKeys = [...new Set(unique.map((team) => team.key).filter((key) => key !== ""))].sort();
    const keyList = availableKeys.length > 0 ? ` (${availableKeys.join(", ")})` : "";
    throw new Error(
      `Multiple Linear teams found in this workspace${keyList}. Set tracker.teamKey to choose which team to discover.`,
    );
  }

  const [only] = unique;
  if (only === undefined || only.id === "") {
    throw new Error(`Linear team "${only?.key ?? ""}" returned an empty team ID.`);
  }
  return { id: only.id, key: normalizeLinearTeamKey(only.key) };
};

/** Truncates a parent spec description when it exceeds `maxChars`. */
export const truncateParentDescription = (
  description: string,
  maxChars: number = MAX_PARENT_DESCRIPTION_CHARS,
): string => {
  if (description.length <= maxChars) return description;
  return `${description.slice(0, maxChars)}\n\n[Parent description truncated at ${maxChars} characters.]`;
};

/** Formats a non-empty Linear attachment title for a pull request URL. */
export const formatLinearAttachmentTitle = (pull: PullRequestLinkInput): string => {
  const explicit = pull.title?.trim() ?? "";
  if (explicit !== "") {
    return explicit.length <= MAX_LINEAR_ATTACHMENT_TITLE_CHARS
      ? explicit
      : explicit.slice(0, MAX_LINEAR_ATTACHMENT_TITLE_CHARS);
  }
  const prNumber = /\/pull\/(\d+)(?:[/?#]|$)/.exec(pull.url.trim())?.[1];
  return prNumber !== undefined ? `Pull Request #${prNumber}` : "Pull Request";
};

const normalizeNativeStateType = (nativeStateType: string | null | undefined): string =>
  nativeStateType?.trim().toLowerCase() ?? "";

const isCanceledStateType = (normalized: string): boolean => normalized === "canceled" || normalized === "cancelled";

/**
 * Resolves a Linear issue's open/closed state.
 *
 * Precedence rule: the `done` label ALWAYS wins over any stuck active or
 * waiting stage label (for example if a crashed run left `implementing`
 * behind and a human verified the work and applied `done`). Linear native
 * `completed` and `canceled` workflow states also resolve to `"closed"`.
 */
export const resolveLinearTicketState = (
  nativeStateType: string | null | undefined,
  labels: readonly string[],
  doneLabel: string,
): TicketState => {
  if (labels.includes(doneLabel)) return "closed";
  const normalized = normalizeNativeStateType(nativeStateType);
  return normalized === "completed" || isCanceledStateType(normalized) ? "closed" : "open";
};

/**
 * Whether a ticket's state still allows reconciling its labels to `done`.
 *
 * Linear's GitHub integration can move an issue to native `completed` when its
 * PR merges, before the runner has swapped `awaiting-human` for `done`. Such a
 * ticket is closed to planning and claiming, but its labels are still stale.
 * Tickets already labelled `done` and native `canceled` tickets never qualify.
 */
export const isLinearStateReconcilable = (
  nativeStateType: string | null | undefined,
  labels: readonly string[],
  doneLabel: string,
): boolean => !labels.includes(doneLabel) && !isCanceledStateType(normalizeNativeStateType(nativeStateType));

export interface LinearStageTransitionOptions {
  readonly doneLabel: string;
  /** Must be explicitly set to `true` to mutate a ticket already marked `done`. */
  readonly allowMutateDone?: boolean;
}

/**
 * Plans an idempotent Linear stage label transition while preserving every
 * non-stage label (such as checkpoint, queue, or domain labels) and refusing
 * to silently mutate tickets marked `done`.
 */
export const planLinearStageLabelTransition = (
  currentLabels: readonly string[],
  targetStage: TicketStage | null,
  vocabulary: LabelVocabulary,
  options: LinearStageTransitionOptions,
): StageLabelTransitionPlan => {
  if (currentLabels.includes(options.doneLabel) && options.allowMutateDone !== true) {
    throw new Error(
      `Refusing to change stage on ticket marked "${options.doneLabel}". Pass allowMutateDone: true to override.`,
    );
  }
  return planStageLabelTransition(currentLabels, targetStage, vocabulary);
};

/**
 * Resolves the effective Linear `done` label from an explicit override or by
 * inferring the label prefix from `policy.labels.run`.
 */
export const inferLinearDoneLabel = (explicitDoneLabel: string | undefined, policy: QueuePolicy): string => {
  if (explicitDoneLabel !== undefined && explicitDoneLabel.trim() !== "") return explicitDoneLabel.trim();
  const runLabel = policy.labels.run;
  const colonIdx = runLabel.indexOf(":");
  if (colonIdx > 0) {
    return resolveDoneLabel({ labelPrefix: runLabel.slice(0, colonIdx) });
  }
  return resolveDoneLabel();
};

/**
 * Plans an atomic, idempotent Linear transition to the configured `done` label:
 * adds `doneLabel`, removes both `awaiting-human` and `run` labels, preserves
 * every unrelated domain/project label, and refuses (as a zero-mutation no-op)
 * to mutate tickets that are already `done` or not solely in `awaiting-human`.
 */
export const planLinearMarkDoneTransition = (
  currentLabels: readonly string[],
  vocabulary: LabelVocabulary,
  doneLabel: string,
): StageLabelTransitionPlan => {
  const stages = stagesOfLabels(currentLabels, vocabulary);
  if (currentLabels.includes(doneLabel) || stages.length !== 1 || stages[0] !== "awaiting-human") {
    return {
      changed: false,
      addedLabels: [],
      removedLabels: [],
      nextLabels: [...currentLabels],
    };
  }

  const removable = new Set<string>([vocabulary.run, vocabulary.awaitingHuman]);
  const removedLabels: string[] = [];
  const nextLabels: string[] = [];

  for (const label of currentLabels) {
    if (removable.has(label)) {
      if (!removedLabels.includes(label)) removedLabels.push(label);
    } else {
      nextLabels.push(label);
    }
  }

  nextLabels.push(doneLabel);
  return {
    changed: true,
    addedLabels: [doneLabel],
    removedLabels,
    nextLabels,
  };
};

export interface LinearReconciliationCandidate {
  readonly ticketId: TicketId;
  readonly displayId: string;
  readonly mergedPullNumbers: readonly number[];
}

export interface LinearReconciliationOptions {
  readonly doneLabel?: string;
}

const REPO_SLUG_PATTERN = /^[a-z0-9-]+\/[a-z0-9._-]+$/;

/**
 * Identifies Linear tickets eligible for automatic post-merge reconciliation to
 * `done`. A ticket qualifies only when it is open or natively `completed` (never
 * already `done` or `canceled`), carries exactly one stage label and it is
 * `awaiting-human`, has zero open Runner PRs, and has at least one merged Runner
 * PR targeting the Main Branch.
 */
export const findReconcilableLinearTickets = (
  snapshot: QueueSnapshot,
  options: LinearReconciliationOptions = {},
): readonly LinearReconciliationCandidate[] => {
  if (snapshot.trackerType !== "linear") return [];
  if (snapshot.defaultBranch.status !== "loaded" || snapshot.pulls.status !== "loaded") return [];

  const mainBranch = snapshot.defaultBranch.value.name;
  const repository = pullRepositoryOf(snapshot);
  const isRepoSlug = REPO_SLUG_PATTERN.test(repository);
  const { branchPrefix, labels: vocabulary } = snapshot.policy;
  const doneLabel = inferLinearDoneLabel(options.doneLabel, snapshot.policy);

  const allPulls = new Map<number, PullRequestRecord>();
  const conflictingPulls = new Set<number>();
  for (const pr of snapshot.pulls.value) {
    const seen = allPulls.get(pr.number);
    if (seen !== undefined && JSON.stringify(seen) !== JSON.stringify(pr)) {
      conflictingPulls.add(pr.number);
    } else if (seen === undefined) {
      allPulls.set(pr.number, pr);
    }
  }

  const openByTicket = new Map<TicketId, number[]>();
  const mergedToMainByTicket = new Map<TicketId, number[]>();
  const conflictingTickets = new Set<TicketId>();

  for (const pr of [...allPulls.values()].sort((a, b) => a.number - b.number)) {
    const ticketId = ticketIdOfBranch(pr.headRef, branchPrefix);
    if (ticketId === null) continue;
    if (pr.headRepo !== null && pr.headRepo.toLowerCase() !== repository) continue;
    if (pr.headRepo === null && isRepoSlug) continue;
    if (conflictingPulls.has(pr.number)) {
      conflictingTickets.add(ticketId);
      continue;
    }
    if (pr.state === "open") {
      openByTicket.set(ticketId, [...(openByTicket.get(ticketId) ?? []), pr.number]);
    } else if (pr.merged && pr.baseRef === mainBranch) {
      mergedToMainByTicket.set(ticketId, [...(mergedToMainByTicket.get(ticketId) ?? []), pr.number]);
    }
  }

  const ticketCopies = new Map<TicketId, TrackedTicket[]>();
  for (const ticket of snapshot.tickets) {
    const list = ticketCopies.get(ticket.id) ?? [];
    list.push(ticket);
    ticketCopies.set(ticket.id, list);
  }

  const candidates: LinearReconciliationCandidate[] = [];
  for (const [ticketId, copies] of [...ticketCopies].sort((a, b) => compareTicketIds(a[0], b[0]))) {
    const first = copies[0];
    if (first === undefined) continue;
    if (copies.length > 1) {
      const shapes = new Set(copies.map((copy) => JSON.stringify({ ...copy, labels: [...copy.labels].sort() })));
      if (shapes.size > 1) continue;
    }
    // A closed ticket needs positive evidence that it was completed; an unknown reason fails closed.
    if (first.state !== "open" && normalizeNativeStateType(first.nativeStateType) !== "completed") continue;
    if (!isLinearStateReconcilable(first.nativeStateType, first.labels, doneLabel)) continue;
    if (conflictingTickets.has(ticketId)) continue;

    const stages = stagesOfLabels(first.labels, vocabulary);
    if (stages.length !== 1 || stages[0] !== "awaiting-human") continue;
    if ((openByTicket.get(ticketId)?.length ?? 0) > 0) continue;

    const mergedPullNumbers = mergedToMainByTicket.get(ticketId) ?? [];
    if (mergedPullNumbers.length === 0) continue;

    candidates.push({
      ticketId,
      displayId: first.displayId,
      mergedPullNumbers,
    });
  }

  return candidates;
};

export interface ReconciledLinearTicket extends LinearReconciliationCandidate {
  readonly result: MarkDoneResult;
}

/**
 * Reconciles every eligible Linear ticket in `snapshot` whose Runner PR merged
 * into the Main Branch by atomically marking it done via `target.markDone`.
 */
export const reconcileMergedLinearTickets = async (options: {
  readonly snapshot: QueueSnapshot;
  readonly target: Pick<IssueTrackerWriter, "markDone">;
  readonly doneLabel?: string;
}): Promise<readonly ReconciledLinearTicket[]> => {
  const candidates = findReconcilableLinearTickets(
    options.snapshot,
    options.doneLabel === undefined ? {} : { doneLabel: options.doneLabel },
  );
  const reconciled: ReconciledLinearTicket[] = [];
  for (const candidate of candidates) {
    const result = await options.target.markDone(candidate.ticketId);
    reconciled.push({ ...candidate, result });
  }
  return reconciled;
};

/**
 * Reconciles merged Linear Runner PRs in `snapshot` and re-reads the queue
 * snapshot whenever any eligible ticket was processed, so downstream work
 * immediately observes the updated `done` state in the same run.
 */
export const reconcileLinearSnapshot = async (options: {
  readonly snapshot: QueueSnapshot;
  readonly tracker: Pick<ReadOnlyIssueTracker, "readQueueSnapshot">;
  readonly target: Pick<IssueTrackerWriter, "markDone">;
  readonly readOptions?: ReadQueueSnapshotOptions;
  readonly doneLabel?: string;
}): Promise<{ readonly snapshot: QueueSnapshot; readonly reconciled: readonly ReconciledLinearTicket[] }> => {
  const reconciled = await reconcileMergedLinearTickets({
    snapshot: options.snapshot,
    target: options.target,
    ...(options.doneLabel === undefined ? {} : { doneLabel: options.doneLabel }),
  });
  const snapshot =
    reconciled.length > 0 ? await options.tracker.readQueueSnapshot(options.readOptions) : options.snapshot;
  return { snapshot, reconciled };
};
