/**
 * Pure Linear issue-tracker domain semantics.
 *
 * Encapsulates Linear status precedence (`done` overrides stuck stage labels),
 * fail-closed done-mutation protection, parent description truncation, and
 * team-key/identifier helpers with zero I/O and zero hardcoded team keys.
 */
import type { TicketId, TicketState } from "./dependency-graph.ts";
import {
  planStageLabelTransition,
  type LabelVocabulary,
  type PullRequestLinkInput,
  type StageLabelTransitionPlan,
  type TicketStage,
} from "./issue-tracker.ts";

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
  const normalized = nativeStateType?.trim().toLowerCase() ?? "";
  if (normalized === "completed" || normalized === "canceled" || normalized === "cancelled") {
    return "closed";
  }
  return "open";
};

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
