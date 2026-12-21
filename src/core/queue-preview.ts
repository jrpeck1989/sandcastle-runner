/**
 * Pure queue selection, eligibility ladder, stack base-branch resolution, and
 * read-only preview renderer.
 *
 * Works against any `QueueSnapshot` produced by an `IssueTracker` adapter
 * (`github-issues`, `linear`, `local-markdown`). Performs zero I/O.
 *
 * Scheduling order:
 *   1. Formal human change requests on open runner PRs
 *   2. Repairs of broken stacks and failing checks
 *   3. Extending the oldest eligible stack
 *   4. Starting a new stack (lowest ticket ID first)
 * Only one ticket runs at a time.
 */
import {
  buildDependencyGraph,
  compareTicketIds,
  findDependencyCycles,
  findDirectionMismatches,
  topologicalSortTickets,
  type TicketDependencyRef,
  type TicketId,
} from "./dependency-graph.ts";
import {
  ACTIVE_TICKET_STAGES,
  stageLabelFor,
  stagesOfLabels,
  trackedLabelsOf,
  type ExplicitTicketLookup,
  type LabelVocabulary,
  type QueuePolicy,
  type QueueSnapshot,
  type TrackedTicket,
} from "./issue-tracker.ts";
import { shortSha } from "./primitives.ts";
import {
  assessPullReadiness,
  branchForTicket,
  buildStacks,
  changeRequests,
  DEFAULT_MISSING_REVIEW_APP_HINT,
  ticketIdOfBranch,
  type PullReadiness,
  type PullRequestRecord,
  type StackModel,
  type StackView,
} from "./pull-evidence.ts";
import { parseTicketConstraints } from "./ticket-constraints.ts";

/** Where new work would branch from. */
export interface BaseTarget {
  readonly branch: string;
  readonly sha: string;
  /** The stack being extended, or null for a new stack on the default branch. */
  readonly stack: string | null;
}

export type RepairKind = "change-request" | "failing-checks" | "broken-stack";

export type QueueAction =
  | { readonly kind: "start"; readonly base: BaseTarget }
  | { readonly kind: "repair"; readonly repair: RepairKind; readonly pull: number; readonly branch: string; readonly detail: string };

export type SkipCode =
  | "not-an-issue"
  | "complete"
  | "conflicting-snapshot"
  | "parent"
  | "not-a-child"
  | "human-only"
  | "not-ready"
  | "conflicting-labels"
  | "not-queued"
  | "factory-blocked"
  | "active"
  | "awaiting-human"
  | "paused"
  | "has-pull-request"
  | "evidence-missing"
  | "dependencies-unknown"
  | "cycle"
  | "waiting"
  | "limit";

export type TicketVerdict =
  | { readonly kind: "eligible"; readonly action: QueueAction }
  | { readonly kind: "skip"; readonly code: SkipCode; readonly reason: string };

export interface PreviewEntry {
  readonly id: TicketId;
  readonly displayId: string;
  readonly title: string;
  readonly verdict: TicketVerdict;
}

export interface StackSummary {
  readonly label: string;
  readonly layers: readonly { readonly pull: number; readonly ticketId: TicketId | null }[];
  readonly problem: string | null;
}

export interface NextCandidate {
  readonly id: TicketId;
  readonly displayId: string;
  readonly title: string;
  readonly action: QueueAction;
}

export interface QueuePreview {
  /** Tracked tickets ordered blockers before dependants, then by natural ID. */
  readonly order: readonly PreviewEntry[];
  readonly next: NextCandidate | null;
  /** Why `next` was selected, or why nothing can run. */
  readonly nextReason: string;
  /** The explicitly requested ticket, if one was specified. */
  readonly explicit: PreviewEntry | null;
  /** Each dependency cycle, as deterministically sorted ticket IDs. */
  readonly cycles: readonly (readonly TicketId[])[];
  /** Open runner stacks, oldest first, or null when PRs could not be read. */
  readonly stacks: readonly StackSummary[] | null;
  readonly limits: { readonly maxStacks: number; readonly maxPullsPerStack: number };
  /** Evidence the preview needed but could not read or verify. */
  readonly evidenceGaps: readonly string[];
  /** Inconsistent tracker state a maintainer should reconcile. */
  readonly reconciliation: readonly string[];
  /** Open tickets carrying no tracked runner label and not explicitly requested. */
  readonly notQueuedCount: number;
}

const skip = (code: SkipCode, reason: string): TicketVerdict => ({ kind: "skip", code, reason });

const displayOf = (ticketId: TicketId, byId: ReadonlyMap<TicketId, TrackedTicket>): string =>
  byId.get(ticketId)?.displayId ?? (/^[0-9]+$/.test(ticketId) ? `#${ticketId}` : ticketId);

const depRefLabel = (dep: TicketDependencyRef, byId: ReadonlyMap<TicketId, TrackedTicket>): string => {
  const local = dep.displayId ?? displayOf(dep.id, byId);
  return dep.externalScope === null ? local : `${dep.externalScope}${local.startsWith("#") ? local : `:${local}`}`;
};

const hasLabel = (ticket: TrackedTicket, label: string): boolean => ticket.labels.includes(label);
const stageLabelList = (ticket: TrackedTicket, vocab: LabelVocabulary): string[] =>
  stagesOfLabels(ticket.labels, vocab).map((stage) => stageLabelFor(stage, vocab));
const isTracked = (ticket: TrackedTicket, vocab: LabelVocabulary): boolean =>
  trackedLabelsOf(vocab).some((label) => hasLabel(ticket, label));

/**
 * Deduplicates tickets by ID. Identical duplicates are noted; disagreeing copies
 * mark the ticket as conflicting while preserving the union of labels for active detection.
 */
const dedupeTickets = (
  tickets: readonly TrackedTicket[],
  notes: string[],
): { byId: Map<TicketId, TrackedTicket>; conflicting: Map<TicketId, readonly string[]> } => {
  const copies = new Map<TicketId, TrackedTicket[]>();
  for (const ticket of tickets) {
    const existing = copies.get(ticket.id) ?? [];
    existing.push(ticket);
    copies.set(ticket.id, existing);
  }
  const byId = new Map<TicketId, TrackedTicket>();
  const conflicting = new Map<TicketId, readonly string[]>();

  for (const [ticketId, list] of [...copies].sort((a, b) => compareTicketIds(a[0], b[0]))) {
    const first = list[0];
    if (first === undefined) continue;
    byId.set(ticketId, first);
    if (list.length === 1) continue;
    const shapes = new Set(list.map((copy) => JSON.stringify({ ...copy, labels: [...copy.labels].sort() })));
    if (shapes.size === 1) {
      notes.push(`${first.displayId} appeared more than once in the tracker listing with identical content; one copy was used.`);
    } else {
      conflicting.set(ticketId, [...new Set(list.flatMap((copy) => copy.labels))].sort());
      notes.push(`${first.displayId} appeared more than once in the tracker listing with different content; rerun the preview.`);
    }
  }
  return { byId, conflicting };
};

const reconcileLabels = (ticket: TrackedTicket, vocab: LabelVocabulary, notes: string[]): void => {
  const leftover = trackedLabelsOf(vocab).filter((label) => hasLabel(ticket, label));
  if (ticket.state === "closed") {
    if (leftover.length > 0) notes.push(`${ticket.displayId} is closed but still labelled ${leftover.join(", ")}.`);
    return;
  }
  const stages = stageLabelList(ticket, vocab);
  if (stages.length > 1) notes.push(`${ticket.displayId} has more than one stage label: ${stages.join(", ")}.`);
  if (stages.length > 0 && !hasLabel(ticket, vocab.run)) {
    notes.push(`${ticket.displayId} has ${stages.join(", ")} without the ${vocab.run} queue label.`);
  }
};

interface PullIndex {
  readonly openByTicket: Map<TicketId, PullRequestRecord[]>;
  readonly mergedByTicket: Map<TicketId, PullRequestRecord[]>;
  readonly factoryOpen: PullRequestRecord[];
  readonly all: Map<number, PullRequestRecord>;
  readonly conflictingTickets: Set<TicketId>;
}

const indexPulls = (
  pulls: readonly PullRequestRecord[],
  scope: string,
  branchPrefix: string,
  notes: string[],
): PullIndex => {
  const all = new Map<number, PullRequestRecord>();
  const conflictingPulls = new Set<number>();
  for (const pr of pulls) {
    const seen = all.get(pr.number);
    if (seen !== undefined && JSON.stringify(seen) !== JSON.stringify(pr)) conflictingPulls.add(pr.number);
    if (seen === undefined) all.set(pr.number, pr);
  }
  for (const number of [...conflictingPulls].sort((a, b) => a - b)) {
    notes.push(`PR #${number} appeared twice with different state while the preview read it; rerun the preview.`);
  }

  const openByTicket = new Map<TicketId, PullRequestRecord[]>();
  const mergedByTicket = new Map<TicketId, PullRequestRecord[]>();
  const factoryOpen: PullRequestRecord[] = [];
  const conflictingTickets = new Set<TicketId>();
  const normalizedScope = scope.toLowerCase();
  const isRepoSlugScope = /^[a-z0-9-]+\/[a-z0-9._-]+$/.test(normalizedScope);

  for (const pr of [...all.values()].sort((a, b) => a.number - b.number)) {
    const ticketId = ticketIdOfBranch(pr.headRef, branchPrefix);
    if (ticketId === null) continue;
    if (pr.headRepo !== null && pr.headRepo.toLowerCase() !== normalizedScope) {
      if (pr.state === "open") {
        notes.push(`PR #${pr.number} uses the runner branch name ${pr.headRef} from another repository and is ignored.`);
      }
      continue;
    }
    if (pr.headRepo === null && isRepoSlugScope) {
      if (pr.state === "open") {
        notes.push(`PR #${pr.number} uses the runner branch name ${pr.headRef} from an unknown repository and is ignored.`);
      }
      continue;
    }
    if (conflictingPulls.has(pr.number)) {
      conflictingTickets.add(ticketId);
      continue;
    }
    if (pr.state === "open") {
      openByTicket.set(ticketId, [...(openByTicket.get(ticketId) ?? []), pr]);
      factoryOpen.push(pr);
    } else if (pr.merged) {
      mergedByTicket.set(ticketId, [...(mergedByTicket.get(ticketId) ?? []), pr]);
    }
  }

  return { openByTicket, mergedByTicket, factoryOpen, all, conflictingTickets };
};

interface EvaluationContext {
  readonly byId: Map<TicketId, TrackedTicket>;
  readonly conflicting: Map<TicketId, readonly string[]>;
  readonly mismatches: Map<TicketId, TicketId[]>;
  readonly cycleOf: Map<TicketId, readonly TicketId[]>;
  readonly pulls: PullIndex | null;
  readonly pullsMissing: string | null;
  readonly stacks: StackModel | null;
  readonly defaultBranch: QueueSnapshot["defaultBranch"];
  readonly policy: QueuePolicy;
  readonly readiness: (pr: PullRequestRecord) => PullReadiness;
}

const stageSummary = (ticket: TrackedTicket, vocab: LabelVocabulary): string => {
  const stages = stageLabelList(ticket, vocab);
  return stages.length === 0 ? "no stage label" : stages.join(", ");
};

const lightweightUnblockLabelsOf = (policy: QueuePolicy): readonly string[] =>
  policy.lightweightUnblockLabels !== undefined && policy.lightweightUnblockLabels.length > 0
    ? policy.lightweightUnblockLabels
    : [policy.labels.awaitingHuman];

const isLightweightUnblockReady = (ticket: TrackedTicket, ctx: EvaluationContext): boolean => {
  if (ctx.policy.stackMode !== "branch" || ctx.policy.lightweightStack !== true) return false;
  if (ticket.state !== "open" || ctx.conflicting.has(ticket.id)) return false;
  const vocab = ctx.policy.labels;
  const stages = stagesOfLabels(ticket.labels, vocab);
  if (stages.length > 1) return false;
  if (stages.some((stage) => stage === "blocked" || ACTIVE_TICKET_STAGES.includes(stage))) return false;
  const unblockLabels = lightweightUnblockLabelsOf(ctx.policy);
  return unblockLabels.some((label) => hasLabel(ticket, label));
};

const lightweightBranchOf = (ticket: TrackedTicket, policy: QueuePolicy): string =>
  ticket.branchName !== undefined && ticket.branchName !== null && ticket.branchName.trim() !== ""
    ? ticket.branchName.trim()
    : branchForTicket(ticket.id, policy.branchPrefix);

const lightweightAncestorsOf = (
  ticket: TrackedTicket,
  ctx: EvaluationContext,
  seen: Set<TicketId> = new Set(),
): { readonly linear: boolean; readonly chain: readonly TrackedTicket[] } => {
  if (seen.has(ticket.id)) return { linear: false, chain: [] };
  const nextSeen = new Set(seen);
  nextSeen.add(ticket.id);
  const openBlockers =
    ticket.blockedBy.status === "loaded"
      ? ticket.blockedBy.items.filter((b) => b.externalScope === null && b.state === "open")
      : [];
  if (openBlockers.length === 0) return { linear: true, chain: [ticket] };

  const ancestorChains: (readonly TrackedTicket[])[] = [];
  for (const blocker of openBlockers) {
    const other = ctx.byId.get(blocker.id);
    if (other === undefined || !isLightweightUnblockReady(other, ctx)) {
      return { linear: false, chain: [] };
    }
    const sub = lightweightAncestorsOf(other, ctx, nextSeen);
    if (!sub.linear) return { linear: false, chain: [] };
    ancestorChains.push(sub.chain);
  }
  // All open blockers must lie on a single linear chain (the longest chain must contain all others).
  const longest = [...ancestorChains].sort((a, b) => b.length - a.length)[0] ?? [];
  const longestIds = new Set(longest.map((item) => item.id));
  for (const chain of ancestorChains) {
    if (chain.some((item) => !longestIds.has(item.id))) {
      return { linear: false, chain: [] };
    }
  }
  return { linear: true, chain: [...longest, ticket] };
};

const countLightweightStacks = (ctx: EvaluationContext): number => {
  if (ctx.policy.stackMode !== "branch" || ctx.policy.lightweightStack !== true) return 0;
  let roots = 0;
  for (const ticket of ctx.byId.values()) {
    if (!isLightweightUnblockReady(ticket, ctx)) continue;
    if ((ctx.pulls?.openByTicket.get(ticket.id)?.length ?? 0) > 0) continue;
    const hasOpenLightweightBlocker =
      ticket.blockedBy.status === "loaded" &&
      ticket.blockedBy.items.some((b) => {
        if (b.externalScope !== null || b.state !== "open") return false;
        const other = ctx.byId.get(b.id);
        return other !== undefined && isLightweightUnblockReady(other, ctx);
      });
    if (!hasOpenLightweightBlocker) roots += 1;
  }
  return roots;
};

interface LayerProblem {
  readonly reason: string;
  readonly missing: boolean;
}

const layerProblem = (pullNumber: number, ctx: EvaluationContext, need: "ready" | "stable"): LayerProblem | null => {
  const pr = ctx.pulls?.all.get(pullNumber);
  const ticketId = pr === undefined ? null : ticketIdOfBranch(pr.headRef, ctx.policy.branchPrefix);
  const ticket = ticketId === null ? undefined : ctx.byId.get(ticketId);
  if (pr === undefined || ticket === undefined || ticketId === null) {
    return { reason: `PR #${pullNumber} is not a runner PR for a known ticket`, missing: false };
  }
  const vocab = ctx.policy.labels;
  const who = `${ticket.displayId} (PR #${pullNumber})`;
  if (ctx.conflicting.has(ticketId)) return { reason: `${who} has conflicting snapshot data`, missing: true };
  if (
    ticket.state === "closed" ||
    ctx.pulls?.openByTicket.get(ticketId)?.length !== 1 ||
    ctx.pulls.conflictingTickets.has(ticketId)
  ) {
    return { reason: `${who} has inconsistent ticket or PR state`, missing: true };
  }
  if (hasLabel(ticket, vocab.blocked)) {
    return { reason: `${who} is paused for human intervention (${vocab.blocked})`, missing: false };
  }
  const stages = stagesOfLabels(ticket.labels, vocab);
  if (stages.length !== 1 || stages[0] !== "awaiting-human") {
    return { reason: `${who} is not awaiting human review (${stageSummary(ticket, vocab)})`, missing: false };
  }
  if (ctx.defaultBranch.status === "missing") {
    return { reason: `the default branch could not be read: ${ctx.defaultBranch.reason}`, missing: true };
  }
  if (pr.baseRef === ctx.defaultBranch.value.name && pr.baseSha !== ctx.defaultBranch.value.sha) {
    return { reason: `${who} disagrees with the default branch commit`, missing: true };
  }
  const readiness = ctx.readiness(pr);
  if (need === "stable") {
    const changing = readiness.kind === "change-request" || readiness.kind === "failing-checks";
    return changing ? { reason: `${who} needs a repair first: ${readiness.detail}`, missing: false } : null;
  }
  if (readiness.kind !== "ready") {
    return { reason: `${who} is not ready to build on: ${readiness.detail}`, missing: readiness.kind === "unknown" };
  }
  return null;
};

const evaluateAwaiting = (ticket: TrackedTicket, ctx: EvaluationContext): TicketVerdict => {
  const vocab = ctx.policy.labels;
  if (ctx.pulls === null) {
    return skip("evidence-missing", `pull requests could not be read: ${ctx.pullsMissing ?? "unknown"}`);
  }
  if (ctx.pulls.conflictingTickets.has(ticket.id)) {
    return skip("evidence-missing", "its runner PR changed while the preview read it; rerun the preview");
  }
  const prs = ctx.pulls.openByTicket.get(ticket.id) ?? [];
  if (prs.length === 0) {
    if (ctx.policy.lightweightStack === true) {
      return skip("awaiting-human", `${lightweightBranchOf(ticket, ctx.policy)} awaits human testing/review`);
    }
    return skip("evidence-missing", `labelled ${vocab.awaitingHuman} but has no open runner PR`);
  }
  if (prs.length > 1) {
    return skip("evidence-missing", `has ${prs.length} open runner PRs (${prs.map((p) => `#${p.number}`).join(", ")})`);
  }
  const pr = prs[0];
  if (pr === undefined) return skip("evidence-missing", `labelled ${vocab.awaitingHuman} but has no open runner PR`);
  const view = ctx.stacks?.stackOf.get(pr.number);
  if (view === undefined) return skip("evidence-missing", `PR #${pr.number} is not in any stack the preview could read`);
  if (view.unverified !== null) return skip("evidence-missing", `${view.label} could not be verified: ${view.unverified}`);

  const position = view.layers.indexOf(pr.number);
  for (const below of view.layers.slice(0, position)) {
    const problem = layerProblem(below, ctx, "stable");
    if (problem !== null) return skip("paused", `waiting for an ancestor in ${view.label}: ${problem.reason}`);
  }
  if (view.broken !== null) {
    if (position === 0) {
      return {
        kind: "eligible",
        action: { kind: "repair", repair: "broken-stack", pull: pr.number, branch: pr.headRef, detail: `${view.label}: ${view.broken}` },
      };
    }
    return skip("paused", `${view.label} needs restacking from its bottom PR first`);
  }

  const readiness = ctx.readiness(pr);
  const earlier = changeRequests(pr)?.earlier ?? [];
  const earlierNote =
    earlier.length === 0 ? "" : "; an earlier change request on an older commit is left to the change-request handler";
  switch (readiness.kind) {
    case "change-request":
    case "failing-checks":
      return {
        kind: "eligible",
        action: { kind: "repair", repair: readiness.kind, pull: pr.number, branch: pr.headRef, detail: readiness.detail },
      };
    case "unknown":
      return skip("evidence-missing", readiness.detail);
    case "pending":
      return skip("awaiting-human", `PR #${pr.number} awaits human review; ${readiness.detail}${earlierNote}`);
    case "ready":
      return skip(
        "awaiting-human",
        `PR #${pr.number} passed independent review and checks on ${shortSha(pr.headSha)} and awaits a human${earlierNote}`,
      );
  }
};

const chooseBase = (ticket: TrackedTicket, ctx: EvaluationContext): TicketVerdict => {
  const vocab = ctx.policy.labels;
  if (ticket.blockedBy.status === "missing") {
    return skip("dependencies-unknown", `blockers could not be read: ${ticket.blockedBy.reason}`);
  }
  if (ticket.blocking.status === "missing") {
    return skip("dependencies-unknown", `dependants could not be read: ${ticket.blocking.reason}`);
  }
  const mismatched = ctx.mismatches.get(ticket.id);
  if (mismatched !== undefined) {
    return skip(
      "dependencies-unknown",
      `blockers disagree between the two dependency directions for ${mismatched.map((m) => displayOf(m, ctx.byId)).join(", ")}`,
    );
  }
  const cycle = ctx.cycleOf.get(ticket.id);
  if (cycle !== undefined) {
    return skip("cycle", `in a dependency cycle: ${cycle.map((c) => displayOf(c, ctx.byId)).join(", ")}`);
  }

  const constraints = parseTicketConstraints(ticket.body);
  if (constraints.errors.length > 0) {
    return skip("waiting", `Factory constraints cannot be used: ${constraints.errors.join("; ")}`);
  }
  const nativeBlockers = new Set(
    ticket.blockedBy.items.filter((b) => b.externalScope === null).map((b) => b.id),
  );
  const strays = constraints.requiresMerge.filter((id) => !nativeBlockers.has(id));
  if (strays.length > 0) {
    const names = strays.map((s) => displayOf(s, ctx.byId)).join(", ");
    return skip(
      "waiting",
      `Factory constraints name ${names}, which ${strays.length === 1 ? "is not a native blocker" : "are not native blockers"} of this ticket`,
    );
  }

  for (const requiredId of constraints.requiresMerge) {
    if (!ticket.blockedBy.items.some((b) => b.externalScope === null && b.id === requiredId && b.state === "closed")) continue;
    const branch = ctx.defaultBranch.status === "loaded" ? ctx.defaultBranch.value.name : null;
    const merged = ctx.pulls?.mergedByTicket.get(requiredId);
    if (
      ctx.byId.get(requiredId)?.state !== "closed" ||
      ctx.conflicting.has(requiredId) ||
      ctx.pulls?.conflictingTickets.has(requiredId) ||
      ctx.pulls?.openByTicket.has(requiredId) ||
      !merged?.some((pr) => pr.baseRef === branch)
    ) {
      return skip(
        "evidence-missing",
        `${displayOf(requiredId, ctx.byId)} must have a verified merge into the default branch (Factory constraints)`,
      );
    }
  }

  const openBlockers = ticket.blockedBy.items
    .filter((b) => b.state === "open")
    .sort((a, b) => (a.externalScope ?? "").localeCompare(b.externalScope ?? "") || compareTicketIds(a.id, b.id));

  const waits: string[] = [];
  const prerequisitePulls: PullRequestRecord[] = [];
  const lightweightBlockers: TrackedTicket[] = [];
  let evidenceMissing = false;

  for (const blocker of openBlockers) {
    if (blocker.externalScope !== null) {
      waits.push(`${depRefLabel(blocker, ctx.byId)} is in another repository and must be completed`);
      continue;
    }
    const label = depRefLabel(blocker, ctx.byId);
    const other = ctx.byId.get(blocker.id);
    if (constraints.requiresMerge.includes(blocker.id)) {
      waits.push(`${label} must merge to the default branch first (Factory constraints)`);
      continue;
    }
    if (ctx.policy.stackMode === "none") {
      waits.push(`${label} must be completed first (stacking is disabled: stack.mode = none)`);
      continue;
    }
    if (other === undefined) {
      waits.push(`${label} was not in the tracker listing`);
      evidenceMissing = true;
      continue;
    }
    if (
      ctx.policy.lightweightStack === true &&
      ctx.policy.stackMode === "branch" &&
      (ctx.pulls?.openByTicket.get(blocker.id)?.length ?? 0) === 0
    ) {
      if (isLightweightUnblockReady(other, ctx)) {
        lightweightBlockers.push(other);
        continue;
      }
      waits.push(`${label} is not ready to stack on (${stageSummary(other, vocab)})`);
      continue;
    }
    if (hasLabel(other, vocab.readyForHuman) || !hasLabel(other, vocab.readyForAgent) || !hasLabel(other, vocab.run)) {
      const why = hasLabel(other, vocab.readyForHuman) ? "human-owned" : "not queued runner work";
      waits.push(`${label} is ${why} and must be completed`);
      continue;
    }
    if (ctx.pulls === null) {
      waits.push(`${label}: pull requests could not be read`);
      evidenceMissing = true;
      continue;
    }
    const prs = ctx.pulls.openByTicket.get(blocker.id) ?? [];
    if (ctx.pulls.conflictingTickets.has(blocker.id)) {
      waits.push(`${label}: its runner PR changed while the preview read it`);
      evidenceMissing = true;
      continue;
    }
    if (prs.length !== 1) {
      waits.push(
        prs.length === 0
          ? `${label} has no open runner PR yet (${stageSummary(other, vocab)})`
          : `${label} has several open runner PRs`,
      );
      if (prs.length > 1) evidenceMissing = true;
      continue;
    }
    const singlePr = prs[0];
    if (singlePr !== undefined) prerequisitePulls.push(singlePr);
  }

  if (waits.length > 0) return skip(evidenceMissing ? "evidence-missing" : "waiting", waits.join("; "));
  if (prerequisitePulls.length > 0 && lightweightBlockers.length > 0) {
    return skip("waiting", "prerequisites mix PR-backed and lightweight branch blockers; wait for a merge");
  }
  if (lightweightBlockers.length > 0) {
    const chains = lightweightBlockers.map((blocker) => lightweightAncestorsOf(blocker, ctx));
    if (chains.some((entry) => !entry.linear)) {
      return skip("waiting", "lightweight stack prerequisites are not on a single ready linear chain");
    }
    const longest = [...chains].sort((a, b) => b.chain.length - a.chain.length)[0]?.chain ?? [];
    const longestIds = new Set(longest.map((item) => item.id));
    if (chains.some((entry) => entry.chain.some((item) => !longestIds.has(item.id)))) {
      const names = lightweightBlockers.map((b) => b.displayId).join(", ");
      return skip("waiting", `prerequisites are not on one linear path (${names}); wait for a merge`);
    }
    if (longest.length >= ctx.policy.maxPullsPerStack) {
      return skip(
        "limit",
        `lightweight stack already has ${longest.length} of ${ctx.policy.maxPullsPerStack} unmerged layers`,
      );
    }
    const tip = longest.at(-1);
    const root = longest[0];
    if (tip === undefined || root === undefined) {
      return skip("evidence-missing", "lightweight prerequisite branch could not be resolved");
    }
    if (ctx.defaultBranch.status === "missing") {
      return skip("evidence-missing", `the default branch could not be read: ${ctx.defaultBranch.reason}`);
    }
    const tipBranch = lightweightBranchOf(tip, ctx.policy);
    const rootBranch = lightweightBranchOf(root, ctx.policy);
    const tipSha =
      tip.branchSha !== undefined && tip.branchSha !== null && tip.branchSha.trim() !== ""
        ? tip.branchSha.trim()
        : ctx.defaultBranch.value.sha;
    return {
      kind: "eligible",
      action: { kind: "start", base: { branch: tipBranch, sha: tipSha, stack: rootBranch } },
    };
  }
  if (ctx.pulls === null || ctx.stacks === null) {
    return skip("evidence-missing", `pull requests could not be read: ${ctx.pullsMissing ?? "unknown"}`);
  }

  if (prerequisitePulls.length === 0) {
    if (ctx.defaultBranch.status === "missing") {
      return skip("evidence-missing", `the default branch could not be read: ${ctx.defaultBranch.reason}`);
    }
    const count = ctx.stacks.stacks.length + countLightweightStacks(ctx);
    if (count >= ctx.policy.maxStacks) {
      return skip("limit", `${count} of ${ctx.policy.maxStacks} stacks are open; a new stack waits for a human merge`);
    }
    const { name, sha } = ctx.defaultBranch.value;
    return { kind: "eligible", action: { kind: "start", base: { branch: name, sha, stack: null } } };
  }

  const views = [...new Set(prerequisitePulls.map((pr) => ctx.stacks?.stackOf.get(pr.number)))];
  if (views.some((v) => v === undefined)) {
    return skip("evidence-missing", "a prerequisite PR is not in any stack the preview could read");
  }
  const resolvedStacks = views as StackView[];
  const unverified = resolvedStacks.find((v) => v.unverified !== null);
  if (unverified !== undefined) {
    return skip("evidence-missing", `${unverified.label} could not be verified: ${unverified.unverified ?? ""}`);
  }
  if (resolvedStacks.length > 1) {
    const where = prerequisitePulls
      .map((pr) => {
        const prereqId = ticketIdOfBranch(pr.headRef, ctx.policy.branchPrefix);
        const prereqLabel = prereqId === null ? `PR #${pr.number}` : displayOf(prereqId, ctx.byId);
        return `${prereqLabel} in ${ctx.stacks?.stackOf.get(pr.number)?.label ?? "?"}`;
      })
      .join(", ");
    return skip(
      "waiting",
      `prerequisites are not on one linear path (${where}); wait for a merge or add a Factory constraints exception`,
    );
  }
  const view = resolvedStacks[0];
  if (view === undefined) return skip("evidence-missing", "prerequisite stack could not be resolved");
  if (view.broken !== null) return skip("waiting", `${view.label} needs restacking: ${view.broken}`);

  const highest = Math.max(...prerequisitePulls.map((pr) => view.layers.indexOf(pr.number)));
  const basePullNumber = view.layers[highest];
  const basePull = basePullNumber === undefined ? undefined : ctx.pulls.all.get(basePullNumber);
  if (basePull === undefined) return skip("evidence-missing", `prerequisite PR for ${view.label} is missing from listing`);

  for (const layer of view.layers.slice(0, highest + 1)) {
    const problem = layerProblem(layer, ctx, "ready");
    if (problem !== null) {
      return skip(problem.missing ? "evidence-missing" : "waiting", `cannot build on ${view.label}: ${problem.reason}`);
    }
  }
  if (highest < view.layers.length - 1) {
    const top = view.layers[view.layers.length - 1] ?? 0;
    return skip(
      "waiting",
      `PR #${basePull.number} is not the tip of ${view.label}; PR #${top} sits above it, and new work only extends a stack tip`,
    );
  }
  if (view.layers.length >= ctx.policy.maxPullsPerStack) {
    return skip("limit", `${view.label} already has ${view.layers.length} of ${ctx.policy.maxPullsPerStack} unmerged PRs`);
  }
  return {
    kind: "eligible",
    action: { kind: "start", base: { branch: basePull.headRef, sha: basePull.headSha, stack: view.label } },
  };
};

const evaluateFresh = (ticket: TrackedTicket, ctx: EvaluationContext): TicketVerdict => {
  if (ctx.pulls === null) {
    return skip("evidence-missing", `pull requests could not be read: ${ctx.pullsMissing ?? "unknown"}`);
  }
  if (ctx.pulls.conflictingTickets.has(ticket.id)) {
    return skip("evidence-missing", "its runner PR changed while the preview read it; rerun the preview");
  }
  const openPulls = ctx.pulls.openByTicket.get(ticket.id) ?? [];
  if (openPulls.length > 0) {
    return skip(
      "has-pull-request",
      `already has PR ${openPulls.map((p) => `#${p.number}`).join(", ")}; the runner never claims a ticket twice`,
    );
  }
  const merged = ctx.pulls.mergedByTicket.get(ticket.id) ?? [];
  if (merged.length > 0) {
    return skip(
      "has-pull-request",
      `PR ${merged.map((p) => `#${p.number}`).join(", ")} already merged; completion needs reconciling`,
    );
  }
  return chooseBase(ticket, ctx);
};

const describeAction = (action: QueueAction): string =>
  action.kind === "repair"
    ? `repair (${action.repair}) on PR #${action.pull}: ${action.detail}`
    : action.base.stack === null
      ? `start a new stack from ${action.base.branch} at ${shortSha(action.base.sha)}`
      : `extend ${action.base.stack} from ${action.base.branch} at ${shortSha(action.base.sha)}`;

/** The decision ladder. Completion comes first so a leftover stage label never hides finished work. */
const evaluateTicket = (ticket: TrackedTicket, ctx: EvaluationContext): TicketVerdict => {
  const vocab = ctx.policy.labels;
  if (ticket.state === "closed") return skip("complete", "closed; the runner never reopens a closed ticket");
  if (ctx.conflicting.has(ticket.id)) {
    return skip("conflicting-snapshot", "tracker returned conflicting copies of this ticket; rerun the preview");
  }
  if (ticket.subIssueCount > 0) {
    return skip("parent", `parent specification with ${ticket.subIssueCount} sub-issues; only leaf tickets run`);
  }
  if (ctx.policy.ticketFilter === "child-only" && ticket.parentId === null) {
    return skip("not-a-child", "has no parent specification; ticketFilter is child-only");
  }
  if (hasLabel(ticket, vocab.readyForHuman)) return skip("human-only", `labelled ${vocab.readyForHuman}`);
  const notReady = vocab.notReady.filter((label) => hasLabel(ticket, label));
  if (notReady.length > 0) return skip("not-ready", `labelled ${notReady.join(", ")}`);
  if (!hasLabel(ticket, vocab.readyForAgent)) return skip("not-ready", `not labelled ${vocab.readyForAgent}`);

  const stages = stagesOfLabels(ticket.labels, vocab);
  if (stages.length > 1) {
    return skip("conflicting-labels", `has more than one stage label: ${stageLabelList(ticket, vocab).join(", ")}`);
  }
  if (!hasLabel(ticket, vocab.run)) {
    if (stages.length > 0) return skip("not-queued", `has ${stageLabelList(ticket, vocab).join(", ")} but not ${vocab.run}`);
    const ifQueued = evaluateFresh(ticket, ctx);
    const hint =
      ifQueued.kind === "eligible"
        ? `it could ${describeAction(ifQueued.action)}`
        : `it would still skip (${ifQueued.code}: ${ifQueued.reason})`;
    return skip("not-queued", `not labelled ${vocab.run}; if queued, ${hint}`);
  }

  const stage = stages[0];
  if (stage === "blocked") {
    return skip("factory-blocked", `paused for human intervention (${vocab.blocked}); removing the label hands it back`);
  }
  if (stage !== undefined && ACTIVE_TICKET_STAGES.includes(stage)) {
    return skip(
      "active",
      `owned by a runner execution (${stageLabelFor(stage, vocab)}); if no run is active, the claim is stale and needs reconciling`,
    );
  }
  if (stage === "awaiting-human") return evaluateAwaiting(ticket, ctx);
  return evaluateFresh(ticket, ctx);
};

const evaluateExplicit = (lookup: ExplicitTicketLookup, ctx: EvaluationContext): PreviewEntry => {
  const ticket = ctx.byId.get(lookup.id);
  if (lookup.status === "found" && ticket !== undefined) {
    return { id: ticket.id, displayId: ticket.displayId, title: ticket.title, verdict: evaluateTicket(ticket, ctx) };
  }
  const reason =
    lookup.detail ??
    (lookup.status === "not-a-ticket"
      ? `${lookup.displayId} is not a ticket`
      : `ticket ${lookup.displayId} does not exist in this tracker scope`);
  return { id: lookup.id, displayId: lookup.displayId, title: "", verdict: skip("not-an-issue", reason) };
};

const rankAction = (action: QueueAction, stacks: StackModel | null): [number, string] => {
  if (action.kind === "repair") return [action.repair === "change-request" ? 0 : 1, ""];
  if (action.base.stack === null) return [3, ""];
  const view = stacks?.stacks.find((s) => s.label === action.base.stack);
  return [2, view?.createdAt ?? ""];
};

const chooseNext = (
  order: readonly PreviewEntry[],
  explicit: PreviewEntry | null,
  activeDisplayIds: readonly string[],
  stacks: StackModel | null,
): Pick<QueuePreview, "next" | "nextReason"> => {
  const busy = `One ticket runs at a time, and ${activeDisplayIds.join(", ")} is owned by an active run.`;
  if (activeDisplayIds.length > 0 && explicit?.verdict.kind !== "skip") {
    return { next: null, nextReason: busy };
  }
  const toCandidate = (entry: PreviewEntry): NextCandidate | null =>
    entry.verdict.kind === "eligible"
      ? { id: entry.id, displayId: entry.displayId, title: entry.title, action: entry.verdict.action }
      : null;

  if (explicit !== null) {
    const chosen = toCandidate(explicit);
    if (chosen === null) {
      const reason = explicit.verdict.kind === "skip" ? explicit.verdict.reason : "";
      return { next: null, nextReason: `${explicit.displayId} was requested but cannot run: ${reason}.` };
    }
    return { next: chosen, nextReason: `${explicit.displayId} was requested and can run: ${describeAction(chosen.action)}.` };
  }

  const candidates = order
    .map(toCandidate)
    .filter((c): c is NextCandidate => c !== null)
    .sort((a, b) => {
      const [ra, sa] = rankAction(a.action, stacks);
      const [rb, sb] = rankAction(b.action, stacks);
      return ra - rb || sa.localeCompare(sb) || compareTicketIds(a.id, b.id);
    });
  const first = candidates[0];
  if (first === undefined) return { next: null, nextReason: "No queued ticket can run." };
  const reasons = [
    "a human change request comes first",
    "repairs come before new work",
    "extending the oldest eligible stack comes before a new stack",
    "the lowest-numbered ticket that can start a new stack",
  ];
  const why = reasons[rankAction(first.action, stacks)[0]] ?? "";
  return { next: first, nextReason: `${first.displayId}: ${describeAction(first.action)} (${why}).` };
};

/** Evaluates a tracker snapshot and returns the next candidate plus exact skip reasons for all others. */
export const previewQueue = (snapshot: QueueSnapshot): QueuePreview => {
  const reconciliation: string[] = [];
  const evidenceGaps: string[] = [];
  const { policy } = snapshot;
  const vocab = policy.labels;

  const { byId, conflicting } = dedupeTickets(snapshot.tickets, reconciliation);
  const sorted = [...byId.values()].sort((a, b) => compareTicketIds(a.id, b.id));
  for (const ticket of sorted) reconcileLabels(ticket, vocab, reconciliation);

  const graph = buildDependencyGraph(byId);
  const cycles = findDependencyCycles(graph);
  for (const cycle of cycles) {
    reconciliation.push(`Dependency cycle: ${cycle.map((id) => displayOf(id, byId)).join(", ")}.`);
  }

  if (snapshot.defaultBranch.status === "missing") {
    evidenceGaps.push(`Default branch: ${snapshot.defaultBranch.reason}.`);
  }
  if (snapshot.pulls.status === "missing") {
    evidenceGaps.push(`Pull requests: ${snapshot.pulls.reason}. No work can start safely.`);
  }
  if (policy.stackMode === "github-native" && snapshot.stacks.status === "missing") {
    evidenceGaps.push(`Native stacks: ${snapshot.stacks.reason}. Stack extensions wait.`);
  }
  if (
    policy.stackMode !== "none" &&
    policy.lightweightStack !== true &&
    policy.approval.required !== false &&
    policy.approval.appSlug === null
  ) {
    const hint = policy.approval.missingAppHint ?? DEFAULT_MISSING_REVIEW_APP_HINT;
    evidenceGaps.push(
      `Independent approvals: no review App is configured (${hint}), so no PR counts as approved and stacked work waits. New stacks from the default branch can still start.`,
    );
  }

  const pulls =
    snapshot.pulls.status === "loaded"
      ? indexPulls(snapshot.pulls.value, snapshot.scope, policy.branchPrefix, reconciliation)
      : null;
  const defaultName = snapshot.defaultBranch.status === "loaded" ? snapshot.defaultBranch.value.name : null;
  const stacks =
    pulls === null
      ? null
      : buildStacks(pulls.factoryOpen, snapshot.stacks, defaultName, pulls.all, policy.stackMode);
  if (stacks !== null) reconciliation.push(...stacks.notes);

  if (pulls !== null) {
    for (const ticket of sorted) {
      const open = pulls.openByTicket.get(ticket.id) ?? [];
      const merged = pulls.mergedByTicket.get(ticket.id) ?? [];
      if (ticket.state === "closed" && open.length > 0) {
        reconciliation.push(
          `${ticket.displayId} is closed but PR ${open.map((p) => `#${p.number}`).join(", ")} is still open.`,
        );
      }
      if (ticket.state === "open" && open.length === 0 && merged.length > 0) {
        reconciliation.push(
          `${ticket.displayId} is open but its PR ${merged.map((p) => `#${p.number}`).join(", ")} merged; verify the merge reached the default branch and close it.`,
        );
      }
      if (ticket.state === "open" && hasLabel(ticket, vocab.awaitingHuman) && open.length === 0 && policy.lightweightStack !== true) {
        reconciliation.push(`${ticket.displayId} is labelled ${vocab.awaitingHuman} but has no open runner PR.`);
      }
    }
  }

  const readinessCache = new Map<number, PullReadiness>();
  const ctx: EvaluationContext = {
    byId,
    conflicting,
    mismatches: findDirectionMismatches(byId),
    cycleOf: new Map(cycles.flatMap((cycle) => cycle.map((id) => [id, cycle] as const))),
    pulls,
    pullsMissing: snapshot.pulls.status === "missing" ? snapshot.pulls.reason : null,
    stacks,
    defaultBranch: snapshot.defaultBranch,
    policy,
    readiness: (pr) => {
      const cached = readinessCache.get(pr.number);
      if (cached !== undefined) return cached;
      const result = assessPullReadiness(pr, policy.approval);
      readinessCache.set(pr.number, result);
      return result;
    },
  };

  const explicitId = snapshot.explicit?.status === "found" ? snapshot.explicit.id : null;
  const hasOpenPull = (id: TicketId): boolean => (pulls?.openByTicket.get(id)?.length ?? 0) > 0;
  const reported = (ticket: TrackedTicket): boolean =>
    isTracked(ticket, vocab) || hasOpenPull(ticket.id) || ticket.id === explicitId;

  const openOrder = topologicalSortTickets(graph)
    .map((id) => byId.get(id))
    .filter((ticket): ticket is TrackedTicket => ticket !== undefined);
  const closedTickets = sorted.filter((ticket) => ticket.state === "closed");
  const order: PreviewEntry[] = [...openOrder, ...closedTickets]
    .filter(reported)
    .map((ticket) => ({
      id: ticket.id,
      displayId: ticket.displayId,
      title: ticket.title,
      verdict: evaluateTicket(ticket, ctx),
    }));

  const explicit = snapshot.explicit === null ? null : evaluateExplicit(snapshot.explicit, ctx);
  const activeStageLabels = new Set(ACTIVE_TICKET_STAGES.map((stage) => stageLabelFor(stage, vocab)));
  const labelsOf = (ticket: TrackedTicket): readonly string[] => conflicting.get(ticket.id) ?? ticket.labels;
  const activeDisplayIds = sorted
    .filter((ticket) => ticket.state === "open" && labelsOf(ticket).some((label) => activeStageLabels.has(label)))
    .map((ticket) => ticket.displayId);

  const stackSummaries: StackSummary[] | null =
    stacks === null
      ? null
      : stacks.stacks.map((view) => ({
          label: view.label,
          layers: view.layers.map((pull) => ({
            pull,
            ticketId: ticketIdOfBranch(pulls?.all.get(pull)?.headRef ?? "", policy.branchPrefix),
          })),
          problem: view.broken ?? view.unverified,
        }));

  return {
    order,
    ...chooseNext(order, explicit, activeDisplayIds, stacks),
    explicit,
    cycles,
    stacks: stackSummaries,
    limits: { maxStacks: policy.maxStacks, maxPullsPerStack: policy.maxPullsPerStack },
    evidenceGaps,
    reconciliation,
    notQueuedCount: sorted.filter((ticket) => ticket.state === "open" && !reported(ticket)).length,
  };
};

const cell = (text: string): string => text.replace(/\s+/g, " ").replaceAll("|", "\\|").trim();

const describeVerdict = (verdict: TicketVerdict): string =>
  verdict.kind === "eligible" ? `eligible: ${cell(describeAction(verdict.action))}` : `skip (${verdict.code}): ${cell(verdict.reason)}`;

/** Formats a queue preview as Markdown suitable for terminal output or CI step summaries. */
export const renderQueuePreviewMarkdown = (preview: QueuePreview): string => {
  const lines = [
    "## Queue preview",
    "",
    "This preview is read-only: it performed zero remote mutations and made zero model calls.",
    "",
    preview.next === null
      ? `**Next candidate:** none. ${cell(preview.nextReason)}`
      : `**Next candidate:** ${preview.next.displayId} ${cell(preview.next.title)}. ${cell(preview.nextReason)}`,
    "",
  ];
  if (preview.explicit !== null) {
    lines.push(`**Requested ticket:** ${preview.explicit.displayId}: ${describeVerdict(preview.explicit.verdict)}`, "");
  }
  if (preview.order.length === 0) {
    lines.push("No ticket carries a tracked queue or stage label.", "");
  } else {
    lines.push("| Order | Ticket | Title | Decision |", "| --- | --- | --- | --- |");
    preview.order.forEach((entry, index) => {
      lines.push(`| ${index + 1} | ${entry.displayId} | ${cell(entry.title)} | ${describeVerdict(entry.verdict)} |`);
    });
    lines.push("");
  }
  lines.push(`${preview.notQueuedCount} other open tickets carry no tracked label and are not queued.`, "");

  const { maxStacks, maxPullsPerStack } = preview.limits;
  if (preview.stacks !== null) {
    lines.push(
      "### Stacks",
      "",
      `${preview.stacks.length} of ${maxStacks} stacks open, up to ${maxPullsPerStack} unmerged PRs each. A standalone runner PR counts as a stack.`,
      "",
    );
    for (const stack of preview.stacks) {
      const layers = stack.layers
        .map((layer) => {
          const suffix =
            layer.ticketId === null
              ? ""
              : ` (${/^[0-9]+$/.test(layer.ticketId) ? `#${layer.ticketId}` : layer.ticketId})`;
          return `PR #${layer.pull}${suffix}`;
        })
        .join(" -> ");
      lines.push(`- ${cell(stack.label)}: ${layers}${stack.problem === null ? "" : `. Warning: ${cell(stack.problem)}`}`);
    }
    if (preview.stacks.length > 0) lines.push("");
  }
  if (preview.evidenceGaps.length > 0) {
    lines.push("### Evidence gaps", "", ...preview.evidenceGaps.map((gap) => `- ${cell(gap)}`), "");
  }
  if (preview.reconciliation.length > 0) {
    lines.push("### Needs reconciliation", "", ...preview.reconciliation.map((note) => `- ${cell(note)}`), "");
  }
  return lines.join("\n");
};

/** Formats a queue preview as deterministic pretty-printed JSON. */
export const formatQueuePreviewJson = (preview: QueuePreview): string => `${JSON.stringify(preview, null, 2)}\n`;

/** Validates an `owner/name` repository slug so it can be placed in an API path safely. */
export const parseRepositorySlug = (raw: string | undefined): string => {
  const value = raw?.trim() ?? "";
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(value)) {
    throw new Error(`Repository must look like "owner/name", got "${value}"`);
  }
  return value;
};

/** Parses an optional explicit ticket ID (e.g., `"42"`, `"#42"`, or `"PROJ-42"`). */
export const parseTicketIdInput = (raw: string | undefined): TicketId | null => {
  const value = raw?.trim() ?? "";
  if (value === "") return null;
  const numeric = /^#?([1-9]\d{0,8})$/.exec(value);
  if (numeric?.[1] !== undefined) return numeric[1];
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) return value;
  throw new Error(`Invalid ticket identifier "${value}"`);
};
