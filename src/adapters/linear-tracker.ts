/**
 * Linear implementation of the `IssueTracker` port.
 *
 * Supports both queue discovery mode (paginating a team's issues) and targeted
 * issue list mode (BFS with transitive `blockedBy` resolution, fetching each
 * issue once), parent spec loading with fallback & truncation, status label
 * precedence where `done` wins and is protected against silent mutation,
 * race-safe label creation, UUID-only mutations, and optional lightweight
 * stack mode where `awaiting-human` / `awaiting-human-test` unblocks dependants.
 *
 * Contains zero hardcoded team keys or repository slugs.
 */
import type { DependencyList, TicketDependencyRef, TicketId, TicketState } from "../core/dependency-graph.ts";
import {
  DEFAULT_QUEUE_POLICY,
  resolveDoneLabel,
  type ExplicitTicketLookup,
  type HandoverPostResult,
  type IssueTracker,
  type MarkDoneResult,
  type ParentSpec,
  type PullEvidence,
  type PullRequestLinkInput,
  type PullRequestLinkResult,
  type QueuePolicy,
  type QueueSnapshot,
  type ReadOnlyIssueTracker,
  type ReadQueueSnapshotOptions,
  type StageLabelTransitionPlan,
  type StageTransitionResult,
  type TicketComment,
  type TicketStage,
  type TrackedTicket,
} from "../core/issue-tracker.ts";
import {
  DEFAULT_LINEAR_LABEL_COLOR,
  formatLinearAttachmentTitle,
  inferTeamKeyFromTicketId,
  MAX_PARENT_DESCRIPTION_CHARS,
  normalizeLinearTeamKey,
  planLinearMarkDoneTransition,
  planLinearStageLabelTransition,
  resolveLinearTicketState,
  resolveSingleLinearTeam,
  truncateParentDescription,
  type LinearTeamSummary,
} from "../core/linear-tracker.ts";
import { loaded, type Evidence } from "../core/pull-evidence.ts";
import type { PullEvidenceReader } from "./github-pull-evidence.ts";
import {
  addLinearComment,
  createLinearAttachment,
  ensureLinearLabel,
  fetchLinearComments,
  fetchLinearIssue,
  fetchLinearIssueRelations,
  fetchLinearTeamId,
  fetchLinearTeamIssues,
  fetchLinearTeams,
  setLinearIssueLabelIds,
  type LinearGraphQLRequest,
  type LinearIssueRecord,
  type LinearRelationTarget,
} from "./linear-http.ts";

export interface DefaultBranchRef {
  readonly name: string;
  readonly sha: string;
}

export interface ReadOnlyLinearTrackerOptions {
  /** Linear team key (e.g. `"ENG"`). Optional for single-team workspaces and explicit/targeted lookups. */
  readonly teamKey?: string;
  /** GraphQL transport (use `createLinearReadOnlyTransport` for strictly read-only preview). */
  readonly request: LinearGraphQLRequest;
  readonly policy?: QueuePolicy;
  /** Completion label that takes precedence over stuck stage labels (defaults to `<prefix>:done`). */
  readonly doneLabel?: string;
  /** Default branch metadata used when evaluating queue base targets. Unused with `readPullEvidence`, which reads its own. */
  readonly defaultBranch?: DefaultBranchRef | (() => Promise<Evidence<DefaultBranchRef>>);
  /** Reads runner PRs from the code host. Without it the tracker reports that there are none. */
  readonly readPullEvidence?: PullEvidenceReader;
  readonly maxParentDescriptionChars?: number;
  readonly onWarning?: (message: string) => void;
}

export interface LinearTrackerOptions extends ReadOnlyLinearTrackerOptions {
  /** Color used when creating missing Linear stage labels (defaults to `#5e6ad2`). */
  readonly labelColor?: string;
  /** Must be explicitly `true` to permit mutating a ticket already carrying `doneLabel`. */
  readonly allowMutateDone?: boolean;
}

const DEFAULT_FALLBACK_BRANCH: DefaultBranchRef = { name: "main", sha: "0".repeat(40) };

const resolveDefaultBranch = async (
  source: ReadOnlyLinearTrackerOptions["defaultBranch"],
): Promise<Evidence<DefaultBranchRef>> => {
  if (source === undefined) return loaded(DEFAULT_FALLBACK_BRANCH);
  if (typeof source === "function") return source();
  return loaded(source);
};

const toTicketDependencyRef = (
  target: LinearRelationTarget,
  resolvedStates: ReadonlyMap<TicketId, TicketState>,
): TicketDependencyRef => {
  const knownState = resolvedStates.get(target.id);
  const state: TicketState =
    knownState ??
    (target.stateType === "completed" || target.stateType === "canceled" || target.stateType === "cancelled"
      ? "closed"
      : "open");
  return {
    id: target.id,
    displayId: target.id,
    externalScope: null,
    state,
  };
};

const inferDoneLabel = (explicitDoneLabel: string | undefined, policy: QueuePolicy): string => {
  if (explicitDoneLabel !== undefined && explicitDoneLabel.trim() !== "") return explicitDoneLabel.trim();
  const runLabel = policy.labels.run;
  const colonIdx = runLabel.indexOf(":");
  if (colonIdx > 0) {
    return resolveDoneLabel({ labelPrefix: runLabel.slice(0, colonIdx) });
  }
  return resolveDoneLabel();
};

interface LinearTeamCache {
  readonly teamIdByKey: Map<string, string>;
  discoveredTeam?: LinearTeamSummary;
}

const buildReadOnlyLinearIssueTracker = (
  options: ReadOnlyLinearTrackerOptions,
  cache: LinearTeamCache,
): ReadOnlyIssueTracker => {
  const configuredTeamKey = options.teamKey !== undefined ? normalizeLinearTeamKey(options.teamKey) : undefined;
  const defaultPolicy = options.policy ?? DEFAULT_QUEUE_POLICY;
  const maxParentChars = options.maxParentDescriptionChars ?? MAX_PARENT_DESCRIPTION_CHARS;
  const { request } = options;

  const resolveDiscoveryTeamKey = async (explicitId: TicketId | null): Promise<string> => {
    if (configuredTeamKey !== undefined) return configuredTeamKey;
    if (explicitId !== null) {
      const inferred = inferTeamKeyFromTicketId(explicitId);
      if (inferred !== null) return normalizeLinearTeamKey(inferred);
    }
    if (cache.discoveredTeam !== undefined) return cache.discoveredTeam.key;
    const discovered = resolveSingleLinearTeam(await fetchLinearTeams(request));
    cache.discoveredTeam = discovered;
    cache.teamIdByKey.set(discovered.key, discovered.id);
    return discovered.key;
  };

  return {
    trackerType: "linear",

    async readQueueSnapshot(readOptions: ReadQueueSnapshotOptions = {}): Promise<QueueSnapshot> {
      const policy = readOptions.policy ?? defaultPolicy;
      const doneLabel = inferDoneLabel(options.doneLabel, policy);
      const trimmedExplicit = readOptions.explicitTicketId?.trim() ?? "";
      const explicitId = trimmedExplicit === "" ? null : trimmedExplicit;
      const targets = (readOptions.targetTicketIds ?? [])
        .map((id) => id.trim())
        .filter((id) => id !== "");

      const issuesById = new Map<TicketId, LinearIssueRecord>();
      const blockersById = new Map<TicketId, readonly LinearRelationTarget[]>();
      const explicitBlockingById = new Map<TicketId, readonly LinearRelationTarget[]>();

      let explicitLookup: ExplicitTicketLookup | null = null;

      const recordIssue = (issue: LinearIssueRecord): void => {
        if (!issuesById.has(issue.id)) {
          issuesById.set(issue.id, issue);
          if (issue.parentFetchFailed) {
            options.onWarning?.(`Parent issue could not be loaded for ${issue.id}; continuing without parent context.`);
          }
        }
        if (issue.blockers !== undefined && !blockersById.has(issue.id)) {
          blockersById.set(issue.id, issue.blockers);
        }
        if (issue.blocking !== undefined && !explicitBlockingById.has(issue.id)) {
          explicitBlockingById.set(issue.id, issue.blocking);
        }
      };

      const ensureRelationsLoaded = async (id: TicketId): Promise<readonly LinearRelationTarget[]> => {
        const existing = blockersById.get(id);
        if (existing !== undefined) return existing;
        const relations = await fetchLinearIssueRelations(request, id);
        blockersById.set(id, relations.blockedBy);
        if (relations.blocking !== null) {
          explicitBlockingById.set(id, relations.blocking);
        }
        return relations.blockedBy;
      };

      const bfsResolveTransitive = async (seedIds: readonly TicketId[]): Promise<void> => {
        const queue: TicketId[] = [...seedIds];
        const expanded = new Set<TicketId>();
        while (queue.length > 0) {
          const currentId = queue.shift();
          if (currentId === undefined || expanded.has(currentId)) continue;
          expanded.add(currentId);

          let issue = issuesById.get(currentId);
          if (issue === undefined) {
            const fetched = await fetchLinearIssue(request, currentId);
            if (fetched === null) {
              if (currentId === explicitId) continue;
              throw new Error(`Linear issue not found: ${currentId}`);
            }
            recordIssue(fetched);
            issue = fetched;
          }

          const blockers = await ensureRelationsLoaded(issue.id);
          for (const blocker of blockers) {
            if (!expanded.has(blocker.id)) {
              queue.push(blocker.id);
            }
          }
        }
      };

      let scope = configuredTeamKey ?? "";
      if (targets.length > 0) {
        const seeds = explicitId !== null && !targets.includes(explicitId) ? [...targets, explicitId] : targets;
        await bfsResolveTransitive(seeds);
        if (explicitId !== null) {
          explicitLookup = issuesById.has(explicitId)
            ? { id: explicitId, displayId: explicitId, status: "found" }
            : {
                id: explicitId,
                displayId: explicitId,
                status: "not-found",
                detail: `Linear issue ${explicitId} does not exist`,
              };
        }
        if (scope === "") {
          const firstIssue = issuesById.values().next().value;
          scope = firstIssue?.teamKey ?? inferTeamKeyFromTicketId(targets[0] ?? "") ?? "linear";
        }
      } else {
        const teamKey = await resolveDiscoveryTeamKey(explicitId);
        scope = teamKey;
        const teamIssues = await fetchLinearTeamIssues(request, teamKey);
        for (const issue of teamIssues) {
          recordIssue(issue);
        }

        // Resolve any cross-team or missing blockers referenced by team issues.
        const missingBlockers: TicketId[] = [];
        for (const blockers of blockersById.values()) {
          for (const blocker of blockers) {
            if (!issuesById.has(blocker.id)) missingBlockers.push(blocker.id);
          }
        }
        if (missingBlockers.length > 0) {
          await bfsResolveTransitive(missingBlockers);
        }

        if (explicitId !== null) {
          if (issuesById.has(explicitId)) {
            explicitLookup = { id: explicitId, displayId: explicitId, status: "found" };
          } else {
            const fetched = await fetchLinearIssue(request, explicitId);
            if (fetched === null) {
              explicitLookup = {
                id: explicitId,
                displayId: explicitId,
                status: "not-found",
                detail: `Linear issue ${explicitId} does not exist`,
              };
            } else {
              recordIssue(fetched);
              await bfsResolveTransitive([fetched.id]);
              explicitLookup = { id: fetched.id, displayId: fetched.id, status: "found" };
            }
          }
        }
      }

      // Compute resolved state for every loaded issue (with `done` label precedence).
      const resolvedStates = new Map<TicketId, TicketState>();
      for (const issue of issuesById.values()) {
        const labelNames = issue.labels.map((l) => l.name);
        resolvedStates.set(issue.id, resolveLinearTicketState(issue.stateType, labelNames, doneLabel));
      }

      // Build symmetric fallback `blocking` map when outgoing relations were not supplied.
      const derivedBlocking = new Map<TicketId, TicketDependencyRef[]>();
      for (const [dependantId, blockers] of blockersById.entries()) {
        const depState = resolvedStates.get(dependantId) ?? "open";
        for (const blocker of blockers) {
          const list = derivedBlocking.get(blocker.id) ?? [];
          if (!list.some((item) => item.id === dependantId)) {
            list.push({ id: dependantId, displayId: dependantId, externalScope: null, state: depState });
          }
          derivedBlocking.set(blocker.id, list);
        }
      }

      // Compute child counts across loaded issues so parent specs are recognised even if `children` wasn't populated.
      const childCounts = new Map<TicketId, number>();
      for (const issue of issuesById.values()) {
        if (issue.parent !== null) {
          childCounts.set(issue.parent.id, (childCounts.get(issue.parent.id) ?? 0) + 1);
        }
      }

      const tickets: TrackedTicket[] = [...issuesById.values()].map((issue) => {
        const labelNames = issue.labels.map((l) => l.name);
        const state = resolvedStates.get(issue.id) ?? "open";
        const rawBlockers = blockersById.get(issue.id) ?? [];
        const blockedBy: DependencyList = {
          status: "loaded",
          items: rawBlockers.map((target) => toTicketDependencyRef(target, resolvedStates)),
        };

        const rawOutgoing = explicitBlockingById.get(issue.id);
        const blocking: DependencyList = {
          status: "loaded",
          items:
            rawOutgoing !== undefined
              ? rawOutgoing.map((target) => toTicketDependencyRef(target, resolvedStates))
              : (derivedBlocking.get(issue.id) ?? []),
        };

        return {
          id: issue.id,
          displayId: issue.id,
          title: issue.title,
          state,
          labels: labelNames,
          parentId: issue.parent?.id ?? null,
          subIssueCount: Math.max(issue.subIssueCount, childCounts.get(issue.id) ?? 0),
          body: issue.description,
          blockedBy,
          blocking,
          ...(issue.branchName !== null ? { branchName: issue.branchName } : {}),
          ...(issue.url !== "" ? { url: issue.url } : {}),
        };
      });

      const evidence: PullEvidence =
        options.readPullEvidence !== undefined
          ? await options.readPullEvidence(policy)
          : { defaultBranch: await resolveDefaultBranch(options.defaultBranch), pulls: loaded([]), stacks: loaded([]) };

      return {
        trackerType: "linear",
        scope,
        tickets,
        explicit: explicitLookup,
        ...evidence,
        policy,
      };
    },

    async readComments(ticketId: TicketId): Promise<readonly TicketComment[]> {
      return fetchLinearComments(request, ticketId.trim());
    },

    async readParentSpec(parentId: TicketId): Promise<ParentSpec | null> {
      const issue = await fetchLinearIssue(request, parentId.trim());
      if (issue === null) return null;
      return {
        id: issue.id,
        displayId: issue.id,
        title: issue.title,
        body: truncateParentDescription(issue.description, maxParentChars),
      };
    },
  };
};

/**
 * Creates a strictly read-only Linear `IssueTracker` suitable for `preview`
 * and pre-claim inspection.
 */
export const createReadOnlyLinearIssueTracker = (options: ReadOnlyLinearTrackerOptions): ReadOnlyIssueTracker =>
  buildReadOnlyLinearIssueTracker(options, { teamIdByKey: new Map() });

/**
 * Creates a full read-write Linear `IssueTracker` adapter with instance-scoped
 * team ID caching, UUID-only mutations, race-safe label creation, and
 * fail-closed `"done"` protection.
 */
export const createLinearIssueTracker = (options: LinearTrackerOptions): IssueTracker => {
  const configuredTeamKey = options.teamKey !== undefined ? normalizeLinearTeamKey(options.teamKey) : undefined;
  const policy = options.policy ?? DEFAULT_QUEUE_POLICY;
  const doneLabel = inferDoneLabel(options.doneLabel, policy);
  const labelColor = options.labelColor ?? DEFAULT_LINEAR_LABEL_COLOR;
  const { request } = options;

  // Instance-scoped cache (no module-level global state).
  const cache: LinearTeamCache = { teamIdByKey: new Map() };
  const resolveTeamId = async (issueTeamKey: string | null, ticketId: string): Promise<string> => {
    const rawKey = issueTeamKey ?? configuredTeamKey ?? cache.discoveredTeam?.key ?? inferTeamKeyFromTicketId(ticketId);
    if (rawKey === null) {
      throw new Error(`Cannot determine Linear team key for "${ticketId}". Configure tracker.teamKey.`);
    }
    const key = normalizeLinearTeamKey(rawKey);
    const cached = cache.teamIdByKey.get(key);
    if (cached !== undefined) return cached;
    const fetched = await fetchLinearTeamId(request, key);
    cache.teamIdByKey.set(key, fetched);
    return fetched;
  };

  const reader = buildReadOnlyLinearIssueTracker(
    {
      ...options,
      policy,
      doneLabel,
    },
    cache,
  );

  const applyLabelPlan = async (
    issue: LinearIssueRecord,
    plan: StageLabelTransitionPlan,
  ): Promise<{
    readonly changed: boolean;
    readonly addedLabels: readonly string[];
    readonly removedLabels: readonly string[];
  }> => {
    if (!plan.changed) {
      return {
        changed: false,
        addedLabels: [],
        removedLabels: [],
      };
    }

    const removedSet = new Set(plan.removedLabels);
    const keptLabelIds = issue.labels.filter((label) => !removedSet.has(label.name)).map((label) => label.id);
    const addedLabelIds: string[] = [];

    if (plan.addedLabels.length > 0) {
      const teamId = await resolveTeamId(issue.teamKey, issue.id);
      for (const labelName of plan.addedLabels) {
        const labelId = await ensureLinearLabel(request, teamId, labelName, labelColor);
        addedLabelIds.push(labelId);
      }
    }

    await setLinearIssueLabelIds(request, { id: issue.id, uuid: issue.uuid }, [...keptLabelIds, ...addedLabelIds]);

    return {
      changed: true,
      addedLabels: plan.addedLabels,
      removedLabels: plan.removedLabels,
    };
  };

  return {
    ...reader,

    async setStage(ticketId: TicketId, stage: TicketStage | null): Promise<StageTransitionResult> {
      const issue = await fetchLinearIssue(request, ticketId.trim());
      if (issue === null) {
        throw new Error(`Linear issue not found: ${ticketId}`);
      }
      const currentNames = issue.labels.map((label) => label.name);
      const plan = planLinearStageLabelTransition(currentNames, stage, policy.labels, {
        doneLabel,
        ...(options.allowMutateDone !== undefined ? { allowMutateDone: options.allowMutateDone } : {}),
      });
      const applied = await applyLabelPlan(issue, plan);
      return {
        ticketId: issue.id,
        stage,
        ...applied,
      };
    },

    async postHandover(ticketId: TicketId, body: string): Promise<HandoverPostResult> {
      const issue = await fetchLinearIssue(request, ticketId.trim());
      if (issue === null) {
        throw new Error(`Linear issue not found: ${ticketId}`);
      }
      const result = await addLinearComment(request, { id: issue.id, uuid: issue.uuid }, body);
      return {
        ticketId: issue.id,
        ...(result.commentId !== undefined ? { commentId: result.commentId } : {}),
        ...(result.url !== undefined ? { url: result.url } : {}),
      };
    },

    async linkPullRequest(ticketId: TicketId, pull: PullRequestLinkInput): Promise<PullRequestLinkResult> {
      const issue = await fetchLinearIssue(request, ticketId.trim());
      if (issue === null) {
        throw new Error(`Linear issue not found: ${ticketId}`);
      }
      const trimmedUrl = pull.url.trim();
      const result = await createLinearAttachment(request, { id: issue.id, uuid: issue.uuid }, {
        url: trimmedUrl,
        title: formatLinearAttachmentTitle(pull),
      });
      return {
        ticketId: issue.id,
        linked: true,
        ...(result.attachmentId !== undefined ? { attachmentId: result.attachmentId } : {}),
        ...(result.url !== undefined ? { url: result.url } : { url: trimmedUrl }),
      };
    },

    async markDone(ticketId: TicketId): Promise<MarkDoneResult> {
      const issue = await fetchLinearIssue(request, ticketId.trim());
      if (issue === null) {
        throw new Error(`Linear issue not found: ${ticketId}`);
      }
      const currentNames = issue.labels.map((label) => label.name);
      const plan = planLinearMarkDoneTransition(currentNames, policy.labels, doneLabel);
      const applied = await applyLabelPlan(issue, plan);
      return {
        ticketId: issue.id,
        ...applied,
      };
    },
  };
};
