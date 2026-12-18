/**
 * Pure classification of an implementation run: decides whether a branch is
 * ready for independent review or blocked (with structured reason codes).
 *
 * Invariants:
 * - Only the harness's final answer is inspected (never streamed tool/file echoes).
 * - Blocked signals take strict precedence over completion signals.
 * - Empty diffs, uncommitted files, failed/timed-out/not-run/tampered checks,
 *   history rewrites, and branch renames all prevent progression.
 */
import type { CheckOutcome } from "./check-outcome.ts";
import type { AgentBranchStatus } from "./git-workspace-port.ts";
import type { HarnessId } from "./harness-registry.ts";
import type { HarnessRunResult } from "./harness-runner.ts";
import { finalResult, type ProbeRun } from "./provider-result.ts";

export const COMPLETE_SIGNAL = "<promise>COMPLETE</promise>";
export const BLOCKED_PROMISE_SIGNAL = "<promise>BLOCKED</promise>";
const BLOCKED_OPEN = "<factory-blocked>";
const BLOCKED_CLOSE = "</factory-blocked>";
const MAX_REASON_CHARS = 1_000;
const MAX_LISTED_FILES = 10;

/** The structured blocked signal carrying an agent's plain-English reason. */
export const blockedSignal = (reason: string): string => `${BLOCKED_OPEN}${reason}${BLOCKED_CLOSE}`;

export type AgentReport =
  | {
      readonly kind: "answer";
      readonly completed: boolean;
      /** The agent's blocked reason, or null when no blocked signal was emitted. */
      readonly blocked: string | null;
    }
  | {
      readonly kind: "error";
      readonly detail: string;
      /** True when the harness stopped at its turn or spend cap. */
      readonly budget: boolean;
    }
  | { readonly kind: "timeout" }
  | { readonly kind: "sandbox-failure"; readonly detail: string }
  | { readonly kind: "no-result"; readonly detail: string };

const BUDGET_ERROR = /error_max_turns|error_max_budget|max[ _-]turns|budget/i;

const readBlocked = (text: string): string | null => {
  const start = text.indexOf(BLOCKED_OPEN);
  if (start >= 0) {
    const end = text.indexOf(BLOCKED_CLOSE, start);
    const raw = text.slice(start + BLOCKED_OPEN.length, end < 0 ? undefined : end);
    const reason = raw.replace(/\s+/g, " ").trim().slice(0, MAX_REASON_CHARS);
    return reason === "" ? "the agent gave no reason" : reason;
  }
  if (text.includes(BLOCKED_PROMISE_SIGNAL)) {
    return "the agent signalled BLOCKED";
  }
  return null;
};

/** Parses the final harness answer/error from raw JSONL lines. */
export const readAgentReport = (harness: HarnessId, run: ProbeRun): AgentReport => {
  if (run.sandboxFailed === true) {
    return { kind: "sandbox-failure", detail: run.error ?? "the sandbox failed" };
  }
  if (run.timedOut) return { kind: "timeout" };
  const final = finalResult(harness, run.lines);
  if (final === undefined) {
    const exit = run.exitCode === undefined ? "" : ` (exit code ${String(run.exitCode)})`;
    return { kind: "no-result", detail: run.error ?? `no ${harness} result could be read from the output${exit}` };
  }
  if (final.kind === "error") {
    return { kind: "error", detail: final.text, budget: BUDGET_ERROR.test(final.text) };
  }
  return {
    kind: "answer",
    completed: final.text.includes(COMPLETE_SIGNAL),
    blocked: readBlocked(final.text),
  };
};

/** Adapts a normalised `HarnessRunResult` into an `AgentReport`. */
export const readAgentReportFromHarnessResult = (result: HarnessRunResult): AgentReport => {
  if (!result.ok) {
    if (result.errorCode === "timeout") return { kind: "timeout" };
    return {
      kind: "error",
      detail: result.detail,
      budget: BUDGET_ERROR.test(result.detail),
    };
  }
  return {
    kind: "answer",
    completed: result.output.includes(COMPLETE_SIGNAL),
    blocked: readBlocked(result.output),
  };
};

export interface ImplementBranchEvidence {
  readonly differsFromBase: boolean;
  readonly uncommitted: readonly string[];
  readonly branchStatus?: AgentBranchStatus;
  readonly renamedTo?: string | null;
  readonly quarantineRef?: string;
}

export interface ImplementEvidence {
  readonly agent: AgentReport;
  readonly branch: ImplementBranchEvidence;
  readonly check: CheckOutcome;
}

/** Extracts the raw final answer text from raw JSONL lines (or empty string if unavailable). */
export const readAgentAnswerText = (harness: HarnessId, run: ProbeRun): string => {
  if (run.sandboxFailed === true || run.timedOut) return "";
  const final = finalResult(harness, run.lines);
  return final?.kind === "answer" ? final.text : "";
};

export const BLOCK_CODES = [
  "agent-blocked",
  "budget-exhausted",
  "agent-error",
  "sandbox-failure",
  "missing-completion",
  "no-changes",
  "uncommitted-changes",
  "checks-failed",
  "checks-tampered",
  "base-drift",
  "base-record-forged",
  "missing-base-record",
  "wrong-issue-record",
  "remote-changed",
  "push-refused",
  "remote-unreachable",
  "history-rewritten",
  "branch-renamed",
  "review-exhausted",
  "change-request-exhausted",
  "change-request-empty",
  "restack-conflict",
  "restack-refused",
  "review-malformed",
  "reviewer-mutated-branch",
  "reviewer-not-distinct",
  "review-error",
  "pr-copy-failed",
  "publish-failed",
  "orchestrator-error",
] as const;
export type BlockCode = (typeof BLOCK_CODES)[number];

export interface BlockReason {
  readonly code: BlockCode;
  readonly detail: string;
}

export type ImplementVerdict =
  | { readonly outcome: "ready-for-review" }
  | { readonly outcome: "blocked"; readonly reasons: readonly BlockReason[] };

const agentReason = (agent: AgentReport): BlockReason | null => {
  switch (agent.kind) {
    case "timeout":
      return { code: "budget-exhausted", detail: "the agent ran past its time limit and was stopped" };
    case "sandbox-failure":
      return { code: "sandbox-failure", detail: agent.detail };
    case "no-result":
      return { code: "missing-completion", detail: agent.detail };
    case "error":
      return agent.budget
        ? { code: "budget-exhausted", detail: `the harness stopped at its turn or spend limit: ${agent.detail}` }
        : { code: "agent-error", detail: agent.detail };
    case "answer":
      // Blocked signal ALWAYS takes strict precedence over completion signal.
      if (agent.blocked !== null) return { code: "agent-blocked", detail: agent.blocked };
      return agent.completed
        ? null
        : { code: "missing-completion", detail: "the agent stopped without signalling completion" };
  }
};

export const classifyImplementation = ({ agent, branch, check }: ImplementEvidence): ImplementVerdict => {
  const reasons: BlockReason[] = [];
  const stopped = agentReason(agent);
  if (stopped !== null) reasons.push(stopped);

  if (branch.branchStatus === "history-rewritten") {
    const preserved =
      branch.quarantineRef === undefined ? "" : ` Partial commits were preserved at ${branch.quarantineRef}.`;
    reasons.push({
      code: "history-rewritten",
      detail: `the agent rewrote branch history away from its verified starting commit.${preserved}`,
    });
  } else if (branch.branchStatus === "branch-renamed") {
    const target = branch.renamedTo === null || branch.renamedTo === undefined ? "a detached HEAD" : `branch ${branch.renamedTo}`;
    const preserved =
      branch.quarantineRef === undefined ? "" : ` Partial commits were preserved at ${branch.quarantineRef}.`;
    reasons.push({
      code: "branch-renamed",
      detail: `the agent renamed or switched off the issue branch to ${target}.${preserved}`,
    });
  }

  // Empty diff rejection when the agent claimed completion on an intact branch.
  if (stopped === null && (branch.branchStatus ?? "ok") === "ok" && !branch.differsFromBase) {
    reasons.push({
      code: "no-changes",
      detail: "the agent signalled completion, but the branch has no changes from its base",
    });
  }

  if (branch.uncommitted.length > 0) {
    const listed = branch.uncommitted.slice(0, MAX_LISTED_FILES).join(", ");
    const more = branch.uncommitted.length - MAX_LISTED_FILES;
    reasons.push({
      code: "uncommitted-changes",
      detail: `the agent left changes uncommitted, so they are not on the branch: ${listed}${more > 0 ? ` and ${String(more)} more` : ""}`,
    });
  }

  switch (check.status) {
    case "passed":
      break;
    case "tampered":
      reasons.push({ code: "checks-tampered", detail: check.detail });
      break;
    case "failed":
      reasons.push({ code: "checks-failed", detail: check.detail });
      break;
    case "timed-out":
      reasons.push({ code: "checks-failed", detail: "the verification check ran past its time limit" });
      break;
    case "not-run":
      reasons.push({ code: "checks-failed", detail: `the verification check did not run: ${check.reason}` });
      break;
  }

  return reasons.length === 0 ? { outcome: "ready-for-review" } : { outcome: "blocked", reasons };
};
