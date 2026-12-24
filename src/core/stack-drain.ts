/**
 * Rules for working through a stack queue in GitHub Actions, one workflow run
 * per ticket. `stack-queue.ts` decides which ticket comes next. This module
 * decides whether there may be a next one, and how the next run is started.
 *
 * Every follow-up run carries how many tickets the drain has already run, so
 * `stack.maxTicketsPerDrain` holds across runs that share nothing else.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import type { ResolvedRunnerConfig, TrackerType } from "./config-schema.ts";
import type { TicketId } from "./dependency-graph.ts";
import { defuseMentions, escapeDetailsTags } from "./pr-copywriter.ts";
import { isNonNegativeInteger, isPositiveInteger, isRecord } from "./primitives.ts";
import { sanitise } from "./redaction.ts";
import { budgetOf, chargeFixCycles, recordApproved, type RepairState } from "./repair-state.ts";
import type { RestackStep } from "./restack.ts";
import { decideSettlement, fixCyclesStarted, type SettleJobs } from "./settle-ticket.ts";
import { fixBudgetFor, type ParkedTicket, type StackAutomationStop } from "./stack-queue.ts";

/** The `workflow_dispatch` input a follow-up run carries. A run that a person or a schedule started leaves it blank. */
export const DRAIN_COUNT_INPUT = "drain-count";

/** What Plan & Claim chose, for the jobs that run after it. */
export interface PlannedStackWork {
  /** The formal change request being answered, or null when the ticket's ordinary budget applies. */
  readonly reviewId: number | null;
  /** The commit the work starts from, or null for a new branch. */
  readonly headSha: string | null;
  readonly maxFixCycles: number;
  readonly alreadyRun: number;
}

export const parsePlannedStackWork = (raw: unknown): PlannedStackWork | null => {
  if (!isRecord(raw)) return null;
  const { reviewId, headSha, maxFixCycles, alreadyRun } = raw;
  if (reviewId !== null && !isPositiveInteger(reviewId)) return null;
  if (headSha !== null && (typeof headSha !== "string" || !/^[0-9a-f]{40}$/.test(headSha))) return null;
  if (!isNonNegativeInteger(maxFixCycles) || !isNonNegativeInteger(alreadyRun)) return null;
  return { reviewId, headSha, maxFixCycles, alreadyRun };
};

/** Whether `tracker` supports CI stack draining (`stack.autoDrain` and `Drain After Merge`). */
export const trackerSupportsCiDrain = (tracker: TrackerType): boolean =>
  tracker === "github-issues" || tracker === "linear";

/** Whether this workflow run works through the queue. `requested` is the workflow's `stack-drain` input. */
export const drainsQueue = (config: Pick<ResolvedRunnerConfig, "stack">, requested: boolean): boolean =>
  requested && config.stack.mode === "github-native" && config.stack.autoDrain;

export type DrainCount = { readonly ok: true; readonly count: number | null } | { readonly ok: false; readonly reason: string };

/** Reads the drain count. A value it cannot read is refused, because treating it as zero would restart the limit. */
export const parseDrainCount = (raw: string | undefined): DrainCount => {
  const value = raw?.trim() ?? "";
  if (value === "") return { ok: true, count: null };
  return /^(0|[1-9]\d{0,2})$/.test(value)
    ? { ok: true, count: Number(value) }
    : { ok: false, reason: `Invalid ${DRAIN_COUNT_INPUT} "${value}". Leave it blank: the runner sets it when it continues a drain.` };
};

/** Why a run that continues a drain must be refused, or null. Checked before anything is claimed. */
export const followUpProblem = (input: {
  readonly count: number;
  readonly limit: number;
  readonly live: boolean;
  readonly drains: boolean;
}): string | null => {
  const { count, limit, live, drains } = input;
  if (!live) return "it is not running in live mode. Pass the mode input of the calling workflow on to the delivery workflow.";
  if (!drains) return "stack.autoDrain or the stack-drain input is off now.";
  if (count >= limit) return `the drain already ran ${count} ticket(s), and the limit is ${limit}.`;
  return null;
};

/** How the ticket of this run ended. */
export type DeliveryEnding = "awaiting-human" | "not-approved" | "failed";

export interface DrainDelivery {
  readonly ended: DeliveryEnding;
  /** Fix cycles this run started, or null when no job could say. */
  readonly fixCyclesRun: number | null;
  /** True when the change had passed its checks and review before the run failed. */
  readonly checksPassed: boolean;
}

/** Reads how a delivery ended from the results of its jobs, before Settle Ticket releases the ticket. */
export const deliveryFrom = (jobs: SettleJobs): DrainDelivery => {
  const settlement = decideSettlement(jobs);
  const fixCyclesRun = fixCyclesStarted(jobs);
  if (settlement.stage === "awaiting-human") return { ended: "awaiting-human", fixCyclesRun, checksPassed: true };
  return {
    ended: settlement.reason === "not-approved" ? "not-approved" : "failed",
    fixCyclesRun,
    checksPassed: settlement.stoppedAt === "Publish" || settlement.stoppedAt === "Report",
  };
};

/** Reads Settle Ticket's result and job outputs. Anything incomplete counts as a failure, so it stops the drain. */
export const parseDeliveryEnding = (input: {
  readonly settleResult: string | undefined;
  readonly stage: string | undefined;
  readonly reason: string | undefined;
}): DeliveryEnding => {
  if (input.settleResult !== "success") return "failed";
  if (input.stage === "awaiting-human") return "awaiting-human";
  return input.stage === "blocked" && input.reason === "not-approved" ? "not-approved" : "failed";
};

/**
 * Updates the ticket's stored budget after a run, as the local runner does while
 * it runs. A job that is run again records the same result, not a second charge.
 */
export const recordDelivery = (state: RepairState, work: PlannedStackWork, delivery: DrainDelivery): RepairState => {
  const { reviewId, headSha, maxFixCycles, alreadyRun } = work;
  if (delivery.ended === "awaiting-human") return recordApproved(state, reviewId);
  const left = Math.max(0, maxFixCycles - alreadyRun);
  // When no job could say how many fixes it made, none are left, so an unknown count never adds fixes.
  const spent = Math.min(left, delivery.fixCyclesRun ?? left);
  const recorded = reviewId === null ? state.ordinaryFixCycles : budgetOf(state, reviewId).fixCyclesRun;
  return {
    ...chargeFixCycles(state, reviewId, Math.max(0, alreadyRun + spent - recorded)),
    parked: {
      reviewId,
      headSha,
      codes: [delivery.ended === "not-approved" ? fixBudgetFor(work).exhaustedCode : "orchestrator-error"],
      checkPassed: delivery.checksPassed,
      findings: [],
    },
  };
};

export type DrainStop = "delivery-failed" | "explicit-ticket" | "nothing-started";

/**
 * Why the drain must end before it looks at the queue again, or null to go on.
 * A rejected change does not end it, because the local runner also moves on.
 */
export const stopAfterDelivery = (input: {
  readonly delivery: DeliveryEnding | null;
  /** True when a person asked for one ticket by name. */
  readonly explicitTicket: boolean;
  readonly followUp: boolean;
}): { readonly stop: DrainStop; readonly detail: string } | null => {
  const { delivery, explicitTicket, followUp } = input;
  if (delivery === "failed") {
    return { stop: "delivery-failed", detail: "this run's delivery failed or was cancelled, so the drain does not start another ticket" };
  }
  if (explicitTicket) {
    return { stop: "explicit-ticket", detail: "this run was asked for one ticket; leave the ticket blank to work through the queue" };
  }
  if (delivery === null && followUp) {
    return { stop: "nothing-started", detail: "this follow-up run found no ticket it could start, so another one would not either" };
  }
  return null;
};

export type CallerWorkflow = { readonly ok: true; readonly file: string; readonly ref: string } | { readonly ok: false; readonly reason: string };

/** The consumer workflow to start again, from `GITHUB_WORKFLOW_REF`. Only the default branch's own copy is accepted. */
export const parseCallerWorkflow = (workflowRef: string | undefined, repo: string, defaultBranch: string): CallerWorkflow => {
  const value = workflowRef ?? "";
  const prefix = `${repo}/.github/workflows/`.toLowerCase();
  const at = value.indexOf("@");
  const file = value.slice(prefix.length, at);
  const ref = value.slice(at + 1);
  if (at < 0 || !value.toLowerCase().startsWith(prefix) || !/^[A-Za-z0-9._-]+\.ya?ml$/.test(file)) {
    return { ok: false, reason: `GITHUB_WORKFLOW_REF "${value}" does not name a workflow in ${repo}` };
  }
  if (ref !== `refs/heads/${defaultBranch}`) {
    return { ok: false, reason: `the workflow ran from "${ref}", not from the protected default branch "${defaultBranch}"` };
  }
  return { ok: true, file, ref: defaultBranch };
};

/**
 * Inputs for the follow-up run: the ones this run was started with, so a
 * consumer's own inputs keep their values. A scheduled run has none, so it
 * names the mode; otherwise the follow-up would use the form's default. No
 * ticket is ever passed on, because a run asked for one ticket never drains.
 */
export const followUpInputs = (original: unknown, count: number): Readonly<Record<string, string>> => {
  const inputs: Record<string, string> = {};
  for (const [name, value] of Object.entries(isRecord(original) ? original : {})) {
    if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") inputs[name] = String(value);
  }
  return { ...(Object.keys(inputs).length === 0 ? { mode: "live" } : inputs), [DRAIN_COUNT_INPUT]: String(count) };
};

export interface DrainSummaryInput {
  readonly restacks: readonly RestackStep[];
  readonly parked: readonly ParkedTicket[];
  /** Tickets passed over because their parent issue cannot be used, with the reason. */
  readonly refused: ReadonlyMap<TicketId, string>;
  readonly next: { readonly displayId: string; readonly count: number; readonly limit: number } | null;
  readonly stop: { readonly stop: DrainStop | StackAutomationStop; readonly detail: string } | null;
  readonly secrets: readonly string[];
}

const MAX_LINE_CHARS = 600;

/** Renders what the drain did for the run page. */
export const renderDrainSummary = ({ restacks, parked, refused, next, stop, secrets }: DrainSummaryInput): string => {
  const clean = (text: string): string =>
    escapeDetailsTags(defuseMentions(sanitise(text, secrets, MAX_LINE_CHARS))).replace(/\s+/g, " ").trim();
  const lines = ["## Sandcastle stack drain", ""];
  for (const step of restacks) {
    lines.push(
      step.status === "restacked"
        ? `- PR #${step.pull} was restacked onto \`${clean(step.base.branch)}\`. It needs a new independent review.`
        : `- PR #${step.pull} could not be restacked: ${clean("detail" in step ? step.detail : step.status)}`,
    );
  }
  for (const { ticketId, reason } of parked) lines.push(`- Ticket ${clean(ticketId)} was blocked (${reason.code}): ${clean(reason.detail)}`);
  for (const [ticketId, reason] of refused) lines.push(`- Ticket ${clean(ticketId)} was passed over: ${clean(reason)}`);
  if (lines.length > 2) lines.push("");
  if (next !== null) {
    lines.push(`**Next:** a follow-up run will start ticket ${clean(next.displayId)}. This drain has run ${next.count} of ${next.limit} ticket(s).`);
  }
  if (stop !== null) lines.push(`**Stopped** (${stop.stop}): ${clean(stop.detail)}.`);
  return `${lines.join("\n")}\n`;
};
