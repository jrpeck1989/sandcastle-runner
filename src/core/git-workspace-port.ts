/**
 * Pure port interfaces for `GitWorkspace`, agent session execution, and
 * pluggable check command execution.
 *
 * Core orchestration modules depend only on these types; concrete git CLI,
 * container, and process adapters live under `src/adapters/`.
 */
import type { CheckOutcome, ProcessResult } from "./check-outcome.ts";
import type { TicketId } from "./dependency-graph.ts";
import type { ExecutionLimits, ResolvedRoleAssignment, StructuredOutputMode } from "./harness-registry.ts";
import type { HarnessInvocationMode } from "./harness-runner.ts";
import type { BaseRef, BranchFacts, BranchPlan } from "./issue-branch.ts";
import type { PublishResult } from "./publish-plan.ts";

/** A host directory shared with one agent run. Runners must always mount it read-only. */
export interface ReadOnlyMount {
  readonly source: string;
  readonly target: string;
}

export interface AgentRunRequest {
  readonly prompt: string;
  readonly assignment?: ResolvedRoleAssignment;
  /** Isolated per-role container environment variables (exclusively this role's credential). */
  readonly env?: Readonly<Record<string, string>>;
  readonly limits?: ExecutionLimits;
  readonly mode?: HarnessInvocationMode;
  /** Native JSON Schema enforced by harnesses supporting `native-json-schema`. */
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly structuredOutputMode?: StructuredOutputMode;
  /** Extra mounts for this run only, on top of the configured ones. */
  readonly readOnlyMounts?: readonly ReadOnlyMount[];
}

export interface AgentRunResult extends ProcessResult {
  readonly sandboxFailed?: boolean;
}

export interface ReviewDiffContext {
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly diffStat: string;
  readonly diff: string;
  readonly changedFiles: readonly string[];
  /**
   * One message per work commit between `baseSha` and `headSha` (oldest first), excluding internal base-record commits.
   * Its length is the number of commits ahead of base, whichever session made them.
   */
  readonly commitMessages: readonly string[];
}

export interface ReviewRunOutcome {
  readonly run: AgentRunResult;
  /** True if the reviewer modified any file, created untracked files, committed, or altered refs/HEAD. */
  readonly mutated: boolean;
  readonly mutatedFiles: readonly string[];
  readonly mutationDetail?: string;
}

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
  /** Commits made in this session only: 0 on a resumed branch the agent did not add to. */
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
  /** Computes the exact diff and stat between the verified immediate parent commit (`base.sha`) and current `head`. */
  readonly diffAgainstBase: () => Promise<ReviewDiffContext>;
  /**
   * Runs the independent reviewer in a fresh, isolated checkout and detects any working-tree or git mutation.
   * The `node_modules` of a passed `runCheck` on the same commit is offered to the run as a read-only mount.
   */
  readonly runReview: (request: AgentRunRequest) => Promise<ReviewRunOutcome>;
  /** Reads the current remote tip of the selected base branch to detect parent-only movement / base drift. */
  readonly checkBaseTip: () => Promise<string | null>;
  readonly close: () => Promise<void>;
}

export type OpenableBranchPlan = Extract<BranchPlan, { readonly kind: "create" | "resume" }>;

export interface GitWorkspace {
  readonly inspect: (ticketId: TicketId, base: BaseRef) => Promise<BranchFacts>;
  readonly open: (plan: OpenableBranchPlan) => Promise<WorkSession>;
}
