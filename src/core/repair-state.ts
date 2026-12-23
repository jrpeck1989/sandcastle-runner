/**
 * Durable per-ticket record of repair budgets and handback facts.
 *
 * Kept apart from delivery checkpoints on purpose: the engine clears a
 * checkpoint when its base or head moves, and a budget must survive that.
 *
 * Pure core module: storage arrives through the `RepairStateStore` port.
 */
import type { TicketId } from "./dependency-graph.ts";
import { BLOCK_CODES, type BlockCode } from "./implement-outcome.ts";
import { isNonNegativeInteger, isPositiveInteger, isRecord } from "./primitives.ts";
import type { ReviewFinding } from "./review-verdict.ts";

export const REPAIR_STATE_SCHEMA_VERSION = 1 as const;

/** The separate fix budget of one formal change request. */
export interface ChangeRequestBudget {
  readonly reviewId: number;
  readonly fixCyclesRun: number;
  /** True once the independent reviewer approved work that answers this request. */
  readonly addressed: boolean;
}

/** What the ticket looked like when the runner last parked it as blocked. */
export interface ParkedWork {
  /** The change request being answered when it parked, or null for ordinary work. */
  readonly reviewId: number | null;
  readonly headSha: string | null;
  readonly codes: readonly BlockCode[];
  readonly checkPassed: boolean;
  readonly findings: readonly ReviewFinding[];
}

export interface RepairState {
  readonly schemaVersion: typeof REPAIR_STATE_SCHEMA_VERSION;
  readonly repositoryId: string;
  readonly ticketId: TicketId;
  /** Fix cycles spent on the runner's own review findings since the last approval. */
  readonly ordinaryFixCycles: number;
  readonly changeRequests: readonly ChangeRequestBudget[];
  readonly parked: ParkedWork | null;
  /** True after a restack, until the moved work is independently approved again. */
  readonly needsReview: boolean;
  /** Tips that hold the same work, before and after restacks. */
  readonly sameWorkTips: readonly string[];
}

export interface RepairStateStore {
  load(repositoryId: string, ticketId: TicketId): Promise<RepairState | null>;
  save(state: RepairState): Promise<void>;
}

export const emptyRepairState = (repositoryId: string, ticketId: TicketId): RepairState => ({
  schemaVersion: REPAIR_STATE_SCHEMA_VERSION,
  repositoryId,
  ticketId,
  ordinaryFixCycles: 0,
  changeRequests: [],
  parked: null,
  needsReview: false,
  sameWorkTips: [],
});

/** True when both tips hold the same work, so a restack does not count as a human's change. */
export const isSameWork = (state: RepairState, a: string | null, b: string | null): boolean =>
  a !== null && b !== null && (a === b || (state.sameWorkTips.includes(a) && state.sameWorkTips.includes(b)));

/** Records a restack. `publishedTip` is the head that held this work before GitHub rebased it to `oldTip`. */
export const recordRestack = (
  state: RepairState,
  { oldTip, newTip, publishedTip = oldTip }: { readonly oldTip: string; readonly newTip: string; readonly publishedTip?: string },
): RepairState => {
  const known = state.sameWorkTips.includes(oldTip) || state.sameWorkTips.includes(publishedTip) ? state.sameWorkTips : [];
  return { ...state, needsReview: true, sameWorkTips: [...new Set([...known, publishedTip, oldTip, newTip])] };
};

export const budgetOf = (state: RepairState, reviewId: number): ChangeRequestBudget =>
  state.changeRequests.find((entry) => entry.reviewId === reviewId) ?? { reviewId, fixCyclesRun: 0, addressed: false };

export const withBudget = (state: RepairState, budget: ChangeRequestBudget): RepairState => ({
  ...state,
  changeRequests: [...state.changeRequests.filter((entry) => entry.reviewId !== budget.reviewId), budget],
});

/** Spends fix cycles from the budget of one change request, or from the ordinary one when `reviewId` is null. */
export const chargeFixCycles = (state: RepairState, reviewId: number | null, cycles: number): RepairState => {
  if (reviewId === null) return { ...state, ordinaryFixCycles: state.ordinaryFixCycles + cycles };
  const budget = budgetOf(state, reviewId);
  return withBudget(state, { ...budget, fixCyclesRun: budget.fixCyclesRun + cycles });
};

/** The independent reviewer approved the work and it was published. */
export const recordApproved = (state: RepairState, reviewId: number | null): RepairState => {
  const done: RepairState = { ...state, parked: null, needsReview: false };
  return reviewId === null
    ? { ...done, ordinaryFixCycles: 0 }
    : withBudget(done, { ...budgetOf(done, reviewId), addressed: true });
};

const SHA_40 = /^[0-9a-f]{40}$/;
const isSha = (value: unknown): value is string => typeof value === "string" && SHA_40.test(value);

const isBudget = (value: unknown): value is ChangeRequestBudget =>
  isRecord(value) && isPositiveInteger(value.reviewId) && isNonNegativeInteger(value.fixCyclesRun) && typeof value.addressed === "boolean";

const isFinding = (value: unknown): value is ReviewFinding =>
  isRecord(value) &&
  ["id", "axis", "severity", "file", "summary", "evidence", "suggestedFix"].every((key) => typeof value[key] === "string");

const isParked = (value: unknown): value is ParkedWork =>
  isRecord(value) &&
  (value.reviewId === null || isPositiveInteger(value.reviewId)) &&
  (value.headSha === null || isSha(value.headSha)) &&
  Array.isArray(value.codes) &&
  value.codes.every((code) => (BLOCK_CODES as readonly unknown[]).includes(code)) &&
  typeof value.checkPassed === "boolean" &&
  Array.isArray(value.findings) &&
  value.findings.every(isFinding);

/** Validates a stored record. A damaged one is an error, never a fresh budget. */
export const parseRepairState = (
  raw: unknown,
): { readonly ok: true; readonly state: RepairState } | { readonly ok: false; readonly reason: string } => {
  if (!isRecord(raw)) return { ok: false, reason: "repair state must be a JSON object" };
  const { repositoryId, ticketId, ordinaryFixCycles, changeRequests, parked, needsReview, sameWorkTips } = raw;
  const invalid = (field: string) => ({ ok: false as const, reason: `repair state field "${field}" is missing or invalid` });
  if (raw.schemaVersion !== REPAIR_STATE_SCHEMA_VERSION) return invalid("schemaVersion");
  if (typeof repositoryId !== "string" || repositoryId === "") return invalid("repositoryId");
  if (typeof ticketId !== "string" || ticketId === "") return invalid("ticketId");
  if (!isNonNegativeInteger(ordinaryFixCycles)) return invalid("ordinaryFixCycles");
  if (!Array.isArray(changeRequests) || !changeRequests.every(isBudget)) return invalid("changeRequests");
  if (parked !== null && !isParked(parked)) return invalid("parked");
  if (typeof needsReview !== "boolean") return invalid("needsReview");
  if (!Array.isArray(sameWorkTips) || !sameWorkTips.every(isSha)) return invalid("sameWorkTips");
  return {
    ok: true,
    state: {
      schemaVersion: REPAIR_STATE_SCHEMA_VERSION,
      repositoryId,
      ticketId,
      ordinaryFixCycles,
      changeRequests,
      parked,
      needsReview,
      sameWorkTips,
    },
  };
};
