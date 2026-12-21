/**
 * Evaluates pull request readiness and stack topology: independent review
 * approval on head commit, passing checks, formal human change requests, and
 * linear stack assembly across `github-native`, `branch`, and `none` stack
 * modes. Pure: adapters read remote state and supply plain records.
 */
import type { StackMode } from "./config-schema.ts";
import type { TicketId } from "./dependency-graph.ts";
import { shortSha } from "./primitives.ts";

/** Data read from a remote API, or why it could not be read. */
export type Evidence<T> =
  | { readonly status: "loaded"; readonly value: T }
  | { readonly status: "missing"; readonly reason: string };

export const loaded = <T>(value: T): Evidence<T> => ({ status: "loaded", value });
export const missing = <T>(reason: string): Evidence<T> => ({ status: "missing", reason });

export interface CheckRun {
  readonly id: number;
  readonly name: string;
  /** The GitHub App slug that created the run, or null if unreported. */
  readonly appSlug: string | null;
  readonly externalId: string | null;
  readonly headSha: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export interface CombinedStatus {
  readonly state: string;
  /** Number of commit statuses. GitHub reports `pending` when total is 0. */
  readonly total: number;
}

export interface PullReview {
  readonly id: number;
  /** APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED, or PENDING. */
  readonly state: string;
  readonly commitId: string | null;
  readonly author: string | null;
  readonly authorIsBot: boolean;
  /** Repository association, such as OWNER, MEMBER, or COLLABORATOR. */
  readonly association: string;
}

/** The `stack` object attached to a pull request belonging to a GitHub Native Stack. */
export interface PullStackRef {
  readonly number: number;
  readonly position: number;
  readonly size: number;
}

export interface PullRequestRecord {
  readonly number: number;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly draft: boolean;
  readonly headRef: string;
  readonly headSha: string;
  /** Lower-case `owner/name` of the head repository, or null if unknown. */
  readonly headRepo: string | null;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly createdAt: string;
  readonly author: string | null;
  readonly stack: PullStackRef | null;
  /** Populated only for open runner PRs; null otherwise. */
  readonly checkRuns: Evidence<readonly CheckRun[]> | null;
  readonly statuses: Evidence<CombinedStatus> | null;
  readonly reviews: Evidence<readonly PullReview[]> | null;
}

export interface StackMember {
  readonly number: number;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly headRef: string;
  readonly headSha: string;
}

/** A native GitHub stack as returned by the Stacks REST API, bottom to top. */
export interface NativeStack {
  readonly number: number;
  readonly baseRef: string;
  readonly createdAt: string;
  readonly pulls: readonly StackMember[];
}

export interface ApprovalConfig {
  /** The check run name reported by the independent reviewer on the head commit. */
  readonly checkName: string;
  /** The GitHub App allowed to report it. Null means approvals cannot be verified when required. */
  readonly appSlug: string | null;
  /** When false, skips the independent GitHub App check (used by lightweight branch stacking). Defaults to true. */
  readonly required?: boolean;
  /** Caller-specific hint naming where to configure the review App when `appSlug` is null. */
  readonly missingAppHint?: string;
}

export const DEFAULT_MISSING_REVIEW_APP_HINT = "--review-app / SANDCASTLE_REVIEW_APP";

/** Returns the caller-specific hint for configuring the review App, or the CLI default. */
export const missingReviewAppHint = (config: Pick<ApprovalConfig, "missingAppHint">): string =>
  config.missingAppHint ?? DEFAULT_MISSING_REVIEW_APP_HINT;

export const DEFAULT_BRANCH_PREFIX = "factory/issue-";
const VALID_TICKET_SUFFIX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The branch name used for a ticket's PR. */
export const branchForTicket = (ticketId: TicketId, branchPrefix: string = DEFAULT_BRANCH_PREFIX): string =>
  `${branchPrefix}${ticketId}`;

/** Extracts the ticket ID from a runner branch name, or null if it does not match. */
export const ticketIdOfBranch = (ref: string, branchPrefix: string = DEFAULT_BRANCH_PREFIX): TicketId | null => {
  if (!ref.startsWith(branchPrefix)) return null;
  const suffix = ref.slice(branchPrefix.length);
  return VALID_TICKET_SUFFIX.test(suffix) ? suffix : null;
};

const PASSING_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export type PullReadiness =
  /** Approved on the head commit (when required), with every check passing. */
  | { readonly kind: "ready" }
  /** A trusted human requested changes on the head commit. */
  | { readonly kind: "change-request"; readonly detail: string }
  | { readonly kind: "failing-checks"; readonly detail: string }
  /** Checks still running, draft PR, or no current independent approval yet. */
  | { readonly kind: "pending"; readonly detail: string }
  /** Evidence could not be read or cannot be verified. */
  | { readonly kind: "unknown"; readonly detail: string };

const latestHumanDecisions = (reviews: readonly PullReview[], prAuthor: string | null): PullReview[] => {
  const latest = new Map<string, PullReview>();
  for (const review of [...reviews].sort((a, b) => a.id - b.id)) {
    if (review.author === null || review.authorIsBot || review.author === prAuthor) continue;
    if (!TRUSTED_ASSOCIATIONS.has(review.association)) continue;
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) continue;
    latest.set(review.author, review);
  }
  return [...latest.values()];
};

/** Standing human change requests on the head commit, plus ones left on older commits. */
export const changeRequests = (pr: PullRequestRecord): { current: PullReview[]; earlier: PullReview[] } | null => {
  if (pr.reviews?.status !== "loaded") return null;
  const standing = latestHumanDecisions(pr.reviews.value, pr.author).filter((r) => r.state === "CHANGES_REQUESTED");
  return {
    current: standing.filter((r) => r.commitId === pr.headSha),
    earlier: standing.filter((r) => r.commitId !== pr.headSha),
  };
};

const approvalOf = (pr: PullRequestRecord, runs: readonly CheckRun[], config: ApprovalConfig): PullReadiness | null => {
  if (config.required === false) return null;
  if (config.appSlug === null) {
    return {
      kind: "unknown",
      detail: `independent approval cannot be verified because no review App is configured (${missingReviewAppHint(config)})`,
    };
  }
  const named = runs.filter((run) => run.name === config.checkName && run.headSha === pr.headSha);
  const trusted = named.filter((run) => run.appSlug === config.appSlug).sort((a, b) => b.id - a.id);
  const latest = trusted[0];
  if (latest === undefined) {
    const foreign = named.length > 0 ? `; ignored "${config.checkName}" from another App` : "";
    return { kind: "pending", detail: `no current independent approval on head ${shortSha(pr.headSha)}${foreign}` };
  }
  if (!pr.baseSha || !pr.headSha || latest.externalId !== `pr-${pr.number}:${pr.baseSha}`) {
    return {
      kind: "pending",
      detail: `no independent approval for PR #${pr.number} against its current base ${shortSha(pr.baseSha)}`,
    };
  }
  if (latest.status !== "completed") {
    return { kind: "pending", detail: `independent review of ${shortSha(pr.headSha)} is still running` };
  }
  if (latest.conclusion !== "success") {
    return {
      kind: "pending",
      detail: `independent review of ${shortSha(pr.headSha)} concluded ${latest.conclusion ?? "without a result"}`,
    };
  }
  return null;
};

/** Evaluates whether an open runner PR is safe to build on, or why it cannot be built on yet. */
export const assessPullReadiness = (pr: PullRequestRecord, config: ApprovalConfig): PullReadiness => {
  if (pr.draft) return { kind: "pending", detail: `PR #${pr.number} is a draft` };
  if (pr.reviews === null || pr.checkRuns === null || pr.statuses === null) {
    return { kind: "unknown", detail: `evidence for PR #${pr.number} was not read` };
  }
  if (pr.reviews.status === "missing") {
    return { kind: "unknown", detail: `reviews for PR #${pr.number} could not be read: ${pr.reviews.reason}` };
  }
  const requests = changeRequests(pr);
  if (requests !== null && requests.current.length > 0) {
    const who = requests.current
      .map((r) => r.author ?? "unknown")
      .sort()
      .join(", ");
    return { kind: "change-request", detail: `${who} requested changes on PR #${pr.number} at ${shortSha(pr.headSha)}` };
  }
  if (pr.checkRuns.status === "missing") {
    return { kind: "unknown", detail: `checks for PR #${pr.number} could not be read: ${pr.checkRuns.reason}` };
  }
  if (pr.statuses.status === "missing") {
    return { kind: "unknown", detail: `commit statuses for PR #${pr.number} could not be read: ${pr.statuses.reason}` };
  }
  const runs = pr.checkRuns.value.filter((run) => run.headSha === pr.headSha && run.name !== config.checkName);
  const failed = runs.filter((run) => run.status === "completed" && !PASSING_CONCLUSIONS.has(run.conclusion ?? ""));
  const status = pr.statuses.value;
  if (failed.length > 0 || (status.total > 0 && (status.state === "failure" || status.state === "error"))) {
    const names = failed.map((run) => run.name).sort();
    if (status.total > 0 && status.state !== "success" && status.state !== "pending") {
      names.push(`commit status ${status.state}`);
    }
    return { kind: "failing-checks", detail: `PR #${pr.number} has failing checks: ${names.join(", ")}` };
  }
  if (config.required !== false && runs.length === 0 && status.total === 0) {
    return { kind: "pending", detail: `PR #${pr.number} has no checks on ${shortSha(pr.headSha)}` };
  }
  const running = runs.filter((run) => run.status !== "completed");
  if (running.length > 0 || (status.total > 0 && status.state === "pending")) {
    return { kind: "pending", detail: `checks are still running on PR #${pr.number}` };
  }
  return approvalOf(pr, pr.checkRuns.value, config) ?? { kind: "ready" };
};

/** A linear group of open runner PRs: a native stack, a branch chain, or a standalone PR. */
export interface StackView {
  /** `stack #12` for a native stack, `PR #40` for a standalone or branch-stacked chain. */
  readonly label: string;
  readonly native: number | null;
  readonly createdAt: string;
  /** Open PR numbers, bottom to top. */
  readonly layers: readonly number[];
  /** Why the stack is not a valid linear chain on the default branch, if it is not. */
  readonly broken: string | null;
  /** Why the stack's shape could not be verified, if it could not. */
  readonly unverified: string | null;
}

export interface StackModel {
  readonly stacks: readonly StackView[];
  /** Open runner PR number -> the stack that holds it. */
  readonly stackOf: ReadonlyMap<number, StackView>;
  readonly notes: readonly string[];
}

const chainProblem = (layers: readonly PullRequestRecord[], base: string, defaultBranch: string | null): string | null => {
  const problems: string[] = [];
  if (defaultBranch !== null && base !== defaultBranch) problems.push(`targets ${base}, not ${defaultBranch}`);
  layers.forEach((pr, index) => {
    const previous = index === 0 ? undefined : layers[index - 1];
    const expected = previous === undefined ? base : previous.headRef;
    if (pr.baseRef !== expected) problems.push(`PR #${pr.number} targets ${pr.baseRef}, expected ${expected}`);
  });
  return problems.length === 0 ? null : problems.join("; ");
};

const buildBranchStacks = (open: readonly PullRequestRecord[], defaultBranch: string | null): StackModel => {
  const stacks: StackView[] = [];
  const notes: string[] = [];
  const byHeadRef = new Map<string, PullRequestRecord>();
  for (const pr of open) byHeadRef.set(pr.headRef, pr);

  const childrenOf = new Map<number, PullRequestRecord[]>();
  const roots: PullRequestRecord[] = [];
  for (const pr of [...open].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.number - b.number)) {
    const parent = byHeadRef.get(pr.baseRef);
    if (parent !== undefined && parent.number !== pr.number) {
      const list = childrenOf.get(parent.number) ?? [];
      list.push(pr);
      childrenOf.set(parent.number, list);
    } else {
      roots.push(pr);
    }
  }

  const visited = new Set<number>();
  const collectLinear = (root: PullRequestRecord): StackView => {
    const layers: PullRequestRecord[] = [];
    const problems: string[] = [];
    let current: PullRequestRecord | undefined = root;
    while (current !== undefined) {
      if (visited.has(current.number)) {
        problems.push(`PR #${current.number} forms a branch cycle`);
        break;
      }
      visited.add(current.number);
      const below = layers.at(-1);
      if (below !== undefined && current.baseRef === below.headRef && current.baseSha !== below.headSha) {
        problems.push(`PR #${current.number}'s base changed while the preview read it`);
      }
      layers.push(current);
      const kids: PullRequestRecord[] = childrenOf.get(current.number) ?? [];
      if (kids.length === 0) break;
      if (kids.length > 1) {
        problems.push(`PR #${current.number} has branching children (${kids.map((k) => `PR #${k.number}`).join(", ")})`);
        break;
      }
      current = kids[0];
    }
    const chain = chainProblem(layers, root.baseRef, defaultBranch);
    const unverified = problems.filter((p) => p.includes("changed while"));
    const broken = [...problems.filter((p) => !unverified.includes(p)), ...(chain === null ? [] : [chain])];
    return {
      label: `PR #${root.number}`,
      native: null,
      createdAt: root.createdAt,
      layers: layers.map((pr) => pr.number),
      broken: broken.length === 0 ? null : broken.join("; "),
      unverified: unverified.length === 0 ? null : unverified.join("; "),
    };
  };

  for (const root of roots) {
    if (!visited.has(root.number)) stacks.push(collectLinear(root));
  }
  // Any PR left unvisited is part of a branch cycle or branching fork.
  for (const pr of [...open].sort((a, b) => a.number - b.number)) {
    if (!visited.has(pr.number)) {
      stacks.push(collectLinear(pr));
    }
  }

  stacks.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.layers[0] ?? 0) - (b.layers[0] ?? 0));
  for (const view of stacks) {
    if (view.broken !== null) notes.push(`${view.label} is not a valid linear stack: ${view.broken}.`);
    if (view.unverified !== null) notes.push(`${view.label} could not be verified: ${view.unverified}.`);
  }
  const stackOf = new Map<number, StackView>();
  for (const view of stacks) {
    for (const layer of view.layers) stackOf.set(layer, view);
  }
  return { stacks, stackOf, notes };
};

/**
 * Groups open runner PRs into stacks and verifies linear chain invariants.
 */
export const buildStacks = (
  factoryPulls: readonly PullRequestRecord[],
  nativeStacks: Evidence<readonly NativeStack[]>,
  defaultBranch: string | null,
  allPulls: ReadonlyMap<number, PullRequestRecord>,
  stackMode: StackMode = "github-native",
): StackModel => {
  const open = factoryPulls.filter((pr) => pr.state === "open");

  if (stackMode === "branch") {
    return buildBranchStacks(open, defaultBranch);
  }

  if (stackMode === "none") {
    const stacks: StackView[] = open
      .map((pr) => ({
        label: `PR #${pr.number}`,
        native: null,
        createdAt: pr.createdAt,
        layers: [pr.number],
        broken: chainProblem([pr], pr.baseRef, defaultBranch),
        unverified: null,
      }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.layers[0] ?? 0) - (b.layers[0] ?? 0));
    const notes: string[] = [];
    const stackOf = new Map<number, StackView>();
    for (const view of stacks) {
      if (view.broken !== null) notes.push(`${view.label} is not a valid linear stack: ${view.broken}.`);
      for (const layer of view.layers) stackOf.set(layer, view);
    }
    return { stacks, stackOf, notes };
  }

  const openNumbers = new Set(open.map((pr) => pr.number));
  const stacks: StackView[] = [];
  const notes: string[] = [];
  const placed = new Set<number>();

  if (nativeStacks.status === "loaded") {
    for (const stack of [...nativeStacks.value].sort((a, b) => a.number - b.number)) {
      const openMembers = stack.pulls.filter((member) => member.state === "open");
      if (!openMembers.some((member) => openNumbers.has(member.number))) continue;
      const problems: string[] = [];
      const layers: PullRequestRecord[] = [];
      for (const member of openMembers) {
        const pr = allPulls.get(member.number);
        if (pr === undefined) {
          problems.push(`PR #${member.number} is in the stack but missing from the PR listing`);
          continue;
        }
        if (!openNumbers.has(pr.number)) problems.push(`PR #${pr.number} is not a factory PR`);
        if (pr.headSha !== member.headSha) problems.push(`PR #${pr.number} changed while the preview read it`);
        if (pr.stack !== null && pr.stack.number !== stack.number) {
          problems.push(`PR #${pr.number} reports stack #${pr.stack.number}`);
        }
        const below = layers.at(-1);
        if (below !== undefined && pr.baseRef === below.headRef && pr.baseSha !== below.headSha) {
          problems.push(`PR #${pr.number}'s base changed while the preview read it`);
        }
        layers.push(pr);
      }
      const chain = chainProblem(layers, stack.baseRef, defaultBranch);
      const unverified = problems.filter(
        (problem) => problem.includes("changed while") || problem.includes("missing from") || problem.includes("reports stack"),
      );
      const broken = [...problems.filter((problem) => !unverified.includes(problem)), ...(chain === null ? [] : [chain])];
      const view: StackView = {
        label: `stack #${stack.number}`,
        native: stack.number,
        createdAt: stack.createdAt,
        layers: layers.map((pr) => pr.number),
        broken: broken.length === 0 ? null : broken.join("; "),
        unverified: unverified.length === 0 ? null : unverified.join("; "),
      };
      stacks.push(view);
      for (const pr of layers) placed.add(pr.number);
    }
  }

  const unplacedStacked = new Map<number, PullRequestRecord[]>();
  for (const pr of open) {
    if (placed.has(pr.number)) continue;
    if (pr.stack === null) {
      stacks.push({
        label: `PR #${pr.number}`,
        native: null,
        createdAt: pr.createdAt,
        layers: [pr.number],
        broken: chainProblem([pr], defaultBranch ?? pr.baseRef, defaultBranch),
        unverified: null,
      });
      continue;
    }
    const group = unplacedStacked.get(pr.stack.number) ?? [];
    group.push(pr);
    unplacedStacked.set(pr.stack.number, group);
  }

  for (const [number, group] of [...unplacedStacked].sort((a, b) => a[0] - b[0])) {
    const firstPr = group[0];
    const reason =
      nativeStacks.status === "missing"
        ? `native stacks could not be read: ${nativeStacks.reason}`
        : `GitHub lists PR #${firstPr?.number ?? 0} in stack #${number}, but the Stacks API did not return it`;
    const ordered = [...group].sort((a, b) => (a.stack?.position ?? 0) - (b.stack?.position ?? 0));
    stacks.push({
      label: `stack #${number}`,
      native: number,
      createdAt: ordered.map((pr) => pr.createdAt).sort()[0] ?? "",
      layers: ordered.map((pr) => pr.number),
      broken: null,
      unverified: reason,
    });
  }

  stacks.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.layers[0] ?? 0) - (b.layers[0] ?? 0));
  for (const view of stacks) {
    if (view.broken !== null) notes.push(`${view.label} is not a valid linear stack: ${view.broken}.`);
    if (view.unverified !== null) notes.push(`${view.label} could not be verified: ${view.unverified}.`);
  }
  const stackOf = new Map<number, StackView>();
  for (const view of stacks) {
    for (const layer of view.layers) stackOf.set(layer, view);
  }
  return { stacks, stackOf, notes };
};
