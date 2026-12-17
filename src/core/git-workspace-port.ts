/**
 * Pure port interfaces for `GitWorkspace`, agent session execution, and
 * pluggable check command execution.
 *
 * Core orchestration modules depend only on these types; concrete git CLI,
 * container, and process adapters live under `src/adapters/`.
 */
import type { CheckOutcome, ProcessResult } from "./check-outcome.ts";
import type { BaseRef, BranchFacts, BranchPlan } from "./issue-branch.ts";
import type { PublishResult } from "./publish-plan.ts";

export interface AgentRunRequest {
  readonly prompt: string;
}

export type AgentRunResult = ProcessResult;

export interface CheckExecutionInput {
  /** Clean, git-less host directory containing a checkout of the exact commit to verify. */
  readonly workspaceHostDir: string;
  /** Parent directory used as `GIT_CEILING_DIRECTORIES` when running locally. */
  readonly ceilingDir: string;
  /** Verification command to execute inside `workspaceHostDir` (via `sh -c`). */
  readonly command: string;
  readonly timeoutMs: number;
}

export type CheckCommandRunner = (input: CheckExecutionInput) => Promise<ProcessResult>;

export type AgentBranchStatus = "ok" | "history-rewritten" | "branch-renamed";

export interface BranchState {
  readonly head: string;
  readonly newCommits: number;
  readonly differsFromBase: boolean;
  readonly uncommitted: readonly string[];
  readonly branchStatus: AgentBranchStatus;
  /** Short branch name `HEAD` pointed to when `branchStatus === "branch-renamed"` (or null if detached). */
  readonly renamedTo?: string | null;
  /** Unique quarantine ref preserving commits when `branchStatus` is `history-rewritten` or `branch-renamed`. */
  readonly quarantineRef?: string;
}

export interface WorkSession {
  readonly runAgent: (request: AgentRunRequest) => Promise<AgentRunResult>;
  readonly state: () => Promise<BranchState>;
  readonly runCheck: () => Promise<CheckOutcome>;
  readonly publish: () => Promise<PublishResult>;
  readonly close: () => Promise<void>;
}

export type OpenableBranchPlan = Extract<BranchPlan, { readonly kind: "create" | "resume" }>;

export interface GitWorkspace {
  readonly inspect: (issue: number, base: BaseRef) => Promise<BranchFacts>;
  readonly open: (plan: OpenableBranchPlan) => Promise<WorkSession>;
}
