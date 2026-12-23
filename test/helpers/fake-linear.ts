/**
 * Reusable in-memory Linear GraphQL HTTP double for adapter unit and contract tests.
 *
 * Enforces real Linear API contracts:
 * - bare Authorization header (rejects "Bearer ..." prefix)
 * - mutations (`issueUpdate`, `commentCreate`) require internal UUID, NOT human identifier
 * - `inverseRelations` uses `n.issue` as the blocker source and `n.relatedIssue` as self
 * - supports pagination, parent query failure injection, and `issueLabelCreate` races
 */
import type { ContractPullSeed, ContractTicketSeed } from "../contracts/issue-tracker-contract.ts";
import { branchForTicket, loaded, type CheckRun, type PullRequestRecord } from "../../src/core/pull-evidence.ts";
import type { QueuePolicy } from "../../src/core/issue-tracker.ts";

export interface FakeLinearComment {
  readonly id: string;
  readonly author: string;
  readonly authorIsBot?: boolean;
  readonly guest?: boolean;
  readonly body: string;
  readonly createdAt: string;
}

export interface FakeLinearAttachment {
  readonly id: string;
  readonly url: string;
  readonly title: string;
}

export interface FakeLinearIssue {
  readonly uuid: string;
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly description: string;
  readonly stateType: "started" | "unstarted" | "completed" | "canceled";
  readonly teamKey: string;
  labels: { id: string; name: string }[];
  readonly parentId: string | null;
  readonly subIssueCount: number;
  readonly blockedBy: readonly string[];
  /** Optional explicit outgoing blocking override (for direction mismatch tests). */
  readonly blockingOverride?: readonly string[];
  readonly branchName: string | null;
  readonly comments: FakeLinearComment[];
  readonly attachments: FakeLinearAttachment[];
}

export interface FakeLinearRequestLog {
  readonly operation: string;
  readonly isMutation: boolean;
  readonly authorization: string | null;
  readonly variables: Record<string, unknown>;
}

export interface FakeLinearTeam {
  readonly id: string;
  readonly key: string;
}

export interface FakeLinearOptions {
  readonly apiKey?: string;
  readonly teamKey?: string;
  readonly teamId?: string;
  /** Explicit list of teams in the workspace (overrides single-team `teamKey`/`teamId` default). */
  readonly teams?: readonly FakeLinearTeam[];
  readonly pageSize?: number;
  readonly failParentFor?: readonly string[];
  readonly labelCreateRaceMode?: "throw-then-exists" | "null-then-exists" | "always-fail";
  readonly failMutationFor?: readonly string[];
  readonly failAttachmentFor?: readonly string[];
}

export interface FakeLinearServer {
  readonly fetchFn: typeof fetch;
  readonly requests: FakeLinearRequestLog[];
  readonly mutations: FakeLinearRequestLog[];
  readonly issuesById: Map<string, FakeLinearIssue>;
  readonly issuesByUuid: Map<string, FakeLinearIssue>;
  readonly labelsByName: Map<string, { id: string; name: string }>;
}

const DEFAULT_API_KEY = "test-linear-api-key-99999";

export const createFakeLinearServer = (
  seedIssues: readonly {
    readonly id: string;
    readonly uuid?: string;
    readonly title: string;
    readonly description?: string;
    readonly state?: "open" | "closed";
    readonly stateType?: FakeLinearIssue["stateType"];
    readonly teamKey?: string;
    readonly labels?: readonly string[];
    readonly parentId?: string | null;
    readonly subIssueCount?: number;
    readonly blockedBy?: readonly string[];
    readonly blockingOverride?: readonly string[];
    readonly branchName?: string | null;
    readonly comments?: readonly {
      readonly author: string;
      readonly authorIsBot?: boolean;
      readonly association?: string;
      readonly body: string;
      readonly createdAt?: string;
    }[];
  }[],
  options: FakeLinearOptions = {},
): FakeLinearServer => {
  const expectedApiKey = options.apiKey ?? DEFAULT_API_KEY;
  const defaultTeamKey = options.teamKey ?? options.teams?.[0]?.key ?? "ENG";
  const teamId = options.teamId ?? options.teams?.[0]?.id ?? "team-uuid-0001";
  const workspaceTeams: readonly FakeLinearTeam[] =
    options.teams !== undefined ? options.teams : [{ id: teamId, key: defaultTeamKey }];
  const pageSize = options.pageSize ?? 50;
  const failParentSet = new Set(options.failParentFor ?? []);
  const failMutationSet = new Set(options.failMutationFor ?? []);
  const failAttachmentSet = new Set(options.failAttachmentFor ?? []);

  const labelsByName = new Map<string, { id: string; name: string }>();
  const labelsById = new Map<string, { id: string; name: string }>();
  let nextLabelSeq = 1;
  const getOrCreateSeedLabel = (name: string): { id: string; name: string } => {
    const existing = labelsByName.get(name);
    if (existing !== undefined) return existing;
    const created = { id: `label-uuid-${String(nextLabelSeq++).padStart(4, "0")}`, name };
    labelsByName.set(name, created);
    labelsById.set(created.id, created);
    return created;
  };

  const issuesById = new Map<string, FakeLinearIssue>();
  const issuesByUuid = new Map<string, FakeLinearIssue>();
  let nextCommentSeq = 1;
  let nextAttachmentSeq = 1;

  seedIssues.forEach((seed, idx) => {
    const uuid = seed.uuid ?? `issue-uuid-${String(idx + 1).padStart(4, "0")}`;
    const stateType: FakeLinearIssue["stateType"] =
      seed.stateType ?? (seed.state === "closed" ? "completed" : "started");
    const teamKey = seed.teamKey ?? defaultTeamKey;
    const labels = (seed.labels ?? []).map(getOrCreateSeedLabel);
    const comments: FakeLinearComment[] = (seed.comments ?? []).map((c, cIdx) => ({
      id: `comment-uuid-${String(nextCommentSeq++).padStart(4, "0")}`,
      author: c.author,
      ...(c.authorIsBot !== undefined ? { authorIsBot: c.authorIsBot } : {}),
      guest: c.association === "NONE" && c.authorIsBot !== true,
      body: c.body,
      createdAt: c.createdAt ?? `2026-12-01T00:00:${String(cIdx + 1).padStart(2, "0")}Z`,
    }));

    const record: FakeLinearIssue = {
      uuid,
      id: seed.id,
      title: seed.title,
      url: `https://linear.app/example/issue/${seed.id}`,
      description: seed.description ?? "",
      stateType,
      teamKey,
      labels,
      parentId: seed.parentId ?? null,
      subIssueCount: seed.subIssueCount ?? 0,
      blockedBy: [...(seed.blockedBy ?? [])],
      ...(seed.blockingOverride !== undefined ? { blockingOverride: [...seed.blockingOverride] } : {}),
      branchName: seed.branchName ?? null,
      comments,
      attachments: [],
    };
    issuesById.set(record.id, record);
    issuesByUuid.set(record.uuid, record);
  });

  const requests: FakeLinearRequestLog[] = [];
  const mutations: FakeLinearRequestLog[] = [];

  const childrenOf = (parentId: string): FakeLinearIssue[] =>
    [...issuesById.values()].filter((issue) => issue.parentId === parentId);

  const outgoingBlockingOf = (issue: FakeLinearIssue): string[] => {
    if (issue.blockingOverride !== undefined) return [...issue.blockingOverride];
    return [...issuesById.values()]
      .filter((other) => other.blockedBy.includes(issue.id))
      .map((other) => other.id);
  };

  const serializeIssue = (issue: FakeLinearIssue, includeParent: boolean, includeRelations: boolean): Record<string, unknown> => {
    const parent = issue.parentId !== null ? issuesById.get(issue.parentId) ?? null : null;
    const directChildren = childrenOf(issue.id);
    const subCount = Math.max(issue.subIssueCount, directChildren.length);
    const childrenNodes = Array.from({ length: subCount }, (_, i) => ({
      id: directChildren[i]?.uuid ?? `synthetic-child-${issue.uuid}-${i}`,
    }));

    return {
      id: issue.uuid,
      identifier: issue.id,
      title: issue.title,
      url: issue.url,
      description: issue.description,
      branchName: issue.branchName,
      state: { name: issue.stateType === "completed" ? "Done" : "In Progress", type: issue.stateType },
      team: { key: issue.teamKey },
      labels: { nodes: issue.labels.map((l) => ({ id: l.id, name: l.name })) },
      children: { nodes: childrenNodes },
      ...(includeParent
        ? {
            parent:
              parent === null
                ? null
                : {
                    id: parent.uuid,
                    identifier: parent.id,
                    title: parent.title,
                    description: parent.description,
                  },
          }
        : {}),
      ...(includeRelations
        ? {
            inverseRelations: {
              nodes: issue.blockedBy.map((blockerId) => {
                const blocker = issuesById.get(blockerId);
                return {
                  type: "blocks",
                  issue: {
                    identifier: blockerId,
                    state: blocker !== undefined ? { type: blocker.stateType } : null,
                  },
                  relatedIssue: { identifier: issue.id },
                };
              }),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
            relations: {
              nodes: outgoingBlockingOf(issue).map((depId) => {
                const dep = issuesById.get(depId);
                return {
                  type: "blocks",
                  issue: { identifier: issue.id },
                  relatedIssue: {
                    identifier: depId,
                    state: dep !== undefined ? { type: dep.stateType } : null,
                  },
                };
              }),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          }
        : {}),
    };
  };

  const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const fetchFn: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    const auth = headers.get("Authorization");
    if (auth !== expectedApiKey) {
      return Promise.resolve(new Response("<html><body>Unauthorized</body></html>", { status: 401, statusText: "Unauthorized" }));
    }

    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const parsed = JSON.parse(rawBody) as { query?: string; variables?: Record<string, unknown> };
    const query = parsed.query ?? "";
    const variables = parsed.variables ?? {};
    const opMatch = /\b(query|mutation)\s+(\w+)/.exec(query);
    const isMutation = opMatch?.[1] === "mutation";
    const operation = opMatch?.[2] ?? "anonymous";

    const log: FakeLinearRequestLog = { operation, isMutation, authorization: auth, variables };
    requests.push(log);
    if (isMutation) mutations.push(log);

    const varStr = (key: string): string => (typeof variables[key] === "string" ? variables[key] : "");

    if (operation === "GetIssue") {
      const id = varStr("id");
      const includeParent = /\bparent\s*\{/.test(query);
      if (includeParent && failParentSet.has(id)) {
        return Promise.resolve(jsonResponse({ errors: [{ message: "Parent relation permission denied" }] }));
      }
      const found = issuesById.get(id) ?? issuesByUuid.get(id) ?? null;
      return Promise.resolve(jsonResponse({ data: { issue: found === null ? null : serializeIssue(found, includeParent, false) } }));
    }

    if (operation === "GetBlockers" || operation === "GetRelations") {
      const id = varStr("id");
      const found = issuesById.get(id) ?? issuesByUuid.get(id) ?? null;
      if (found === null) {
        return Promise.resolve(jsonResponse({ data: { issue: null } }));
      }
      const serialized = serializeIssue(found, false, true);
      return Promise.resolve(
        jsonResponse({
          data: {
            issue: {
              inverseRelations: serialized.inverseRelations,
              relations: serialized.relations,
            },
          },
        }),
      );
    }

    if (operation === "GetTeamIssues") {
      const key = varStr("teamKey");
      const after = typeof variables.after === "string" ? Number(variables.after) : 0;
      const matching = [...issuesById.values()].filter((issue) => issue.teamKey === key);
      const slice = matching.slice(after, after + pageSize);
      const nextOffset = after + slice.length;
      const hasNextPage = nextOffset < matching.length;
      return Promise.resolve(
        jsonResponse({
          data: {
            issues: {
              nodes: slice.map((issue) => serializeIssue(issue, true, true)),
              pageInfo: { hasNextPage, endCursor: hasNextPage ? String(nextOffset) : null },
            },
          },
        }),
      );
    }

    if (operation === "GetComments") {
      const id = varStr("id");
      const after = typeof variables.after === "string" ? Number(variables.after) : 0;
      const found = issuesById.get(id) ?? issuesByUuid.get(id) ?? null;
      if (found === null) {
        return Promise.resolve(jsonResponse({ data: { issue: null } }));
      }
      const slice = found.comments.slice(after, after + pageSize);
      const nextOffset = after + slice.length;
      const hasNextPage = nextOffset < found.comments.length;
      return Promise.resolve(
        jsonResponse({
          data: {
            issue: {
              comments: {
                nodes: slice.map((c) => ({
                  id: c.id,
                  body: c.body,
                  createdAt: c.createdAt,
                  user: c.authorIsBot === true ? null : { name: c.author, guest: c.guest === true },
                  botActor: c.authorIsBot === true ? { name: c.author } : null,
                })),
                pageInfo: { hasNextPage, endCursor: hasNextPage ? String(nextOffset) : null },
              },
            },
          },
        }),
      );
    }

    if (operation === "ListTeams") {
      const after = typeof variables.after === "string" ? Number(variables.after) : 0;
      const slice = workspaceTeams.slice(after, after + pageSize);
      const nextOffset = after + slice.length;
      const hasNextPage = nextOffset < workspaceTeams.length;
      return Promise.resolve(
        jsonResponse({
          data: {
            teams: {
              nodes: slice.map((team) => ({ id: team.id, key: team.key })),
              pageInfo: { hasNextPage, endCursor: hasNextPage ? String(nextOffset) : null },
            },
          },
        }),
      );
    }

    if (operation === "GetTeam") {
      const key = varStr("key");
      const matching = workspaceTeams.filter((team) => team.key === key);
      return Promise.resolve(
        jsonResponse({
          data: {
            teams: {
              nodes: matching.map((team) => ({ id: team.id })),
            },
          },
        }),
      );
    }

    if (operation === "FindLabel") {
      const name = varStr("name");
      const found = labelsByName.get(name);
      return Promise.resolve(
        jsonResponse({
          data: {
            issueLabels: { nodes: found !== undefined ? [{ id: found.id }] : [] },
          },
        }),
      );
    }

    if (operation === "CreateLabel") {
      const name = varStr("name");
      if (options.labelCreateRaceMode === "always-fail") {
        return Promise.resolve(jsonResponse({ errors: [{ message: "Label limit reached" }] }));
      }
      if (options.labelCreateRaceMode === "throw-then-exists") {
        // Simulate concurrent writer creating the label just before our mutation failed.
        getOrCreateSeedLabel(name);
        return Promise.resolve(jsonResponse({ errors: [{ message: "Duplicate label name" }] }));
      }
      if (options.labelCreateRaceMode === "null-then-exists") {
        getOrCreateSeedLabel(name);
        return Promise.resolve(jsonResponse({ data: { issueLabelCreate: { issueLabel: null } } }));
      }
      const created = getOrCreateSeedLabel(name);
      return Promise.resolve(jsonResponse({ data: { issueLabelCreate: { issueLabel: { id: created.id } } } }));
    }

    if (operation === "SetLabels") {
      const uuid = varStr("id");
      const labelIds = Array.isArray(variables.labelIds) ? variables.labelIds.map(String) : [];
      // Strictly enforce UUID-only mutations (never accept human identifier!).
      const found = issuesByUuid.get(uuid);
      if (found === undefined) {
        return Promise.resolve(
          jsonResponse({ errors: [{ message: `Entity not found for UUID "${uuid}" (identifiers are rejected by mutations)` }] }),
        );
      }
      if (failMutationSet.has(found.id)) {
        return Promise.resolve(jsonResponse({ data: { issueUpdate: { success: false } } }));
      }
      found.labels = labelIds.map((id) => labelsById.get(id) ?? { id, name: id });
      return Promise.resolve(jsonResponse({ data: { issueUpdate: { success: true } } }));
    }

    if (operation === "AddComment") {
      const uuid = varStr("issueId");
      const body = varStr("body");
      const found = issuesByUuid.get(uuid);
      if (found === undefined) {
        return Promise.resolve(
          jsonResponse({ errors: [{ message: `Entity not found for UUID "${uuid}" (identifiers are rejected by mutations)` }] }),
        );
      }
      if (failMutationSet.has(found.id)) {
        return Promise.resolve(jsonResponse({ data: { commentCreate: { success: false } } }));
      }
      const commentId = `comment-uuid-${String(nextCommentSeq++).padStart(4, "0")}`;
      const commentUrl = `${found.url}#${commentId}`;
      found.comments.push({
        id: commentId,
        author: "sandcastle-runner",
        authorIsBot: true,
        guest: false,
        body,
        createdAt: `2026-12-01T00:10:${String(nextCommentSeq % 60).padStart(2, "0")}Z`,
      });
      return Promise.resolve(
        jsonResponse({
          data: {
            commentCreate: {
              success: true,
              comment: { id: commentId, url: commentUrl },
            },
          },
        }),
      );
    }

    if (operation === "CreateAttachment") {
      const uuid = varStr("issueId");
      const url = varStr("url");
      const title = varStr("title");
      const found = issuesByUuid.get(uuid);
      if (found === undefined) {
        return Promise.resolve(
          jsonResponse({ errors: [{ message: `Entity not found for UUID "${uuid}" (identifiers are rejected by mutations)` }] }),
        );
      }
      if (url.trim() === "" || title.trim() === "") {
        return Promise.resolve(jsonResponse({ errors: [{ message: "attachmentCreate requires non-empty url and title" }] }));
      }
      if (failMutationSet.has(found.id) || failAttachmentSet.has(found.id)) {
        return Promise.resolve(jsonResponse({ data: { attachmentCreate: { success: false, attachment: null } } }));
      }
      // Linear's attachmentCreate is natively idempotent on (issueId, url): updating an existing attachment in place.
      const existingIdx = found.attachments.findIndex((item) => item.url === url);
      const existing = existingIdx >= 0 ? found.attachments[existingIdx] : undefined;
      const saved: FakeLinearAttachment = {
        id: existing?.id ?? `attachment-uuid-${String(nextAttachmentSeq++).padStart(4, "0")}`,
        url,
        title,
      };
      if (existing !== undefined) {
        found.attachments[existingIdx] = saved;
      } else {
        found.attachments.push(saved);
      }
      return Promise.resolve(
        jsonResponse({
          data: {
            attachmentCreate: {
              success: true,
              attachment: { id: saved.id, url: saved.url },
            },
          },
        }),
      );
    }

    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return Promise.resolve(jsonResponse({ errors: [{ message: `Unhandled Linear operation "${operation}" at ${urlStr}` }] }));
  };

  return {
    fetchFn,
    requests,
    mutations,
    issuesById,
    issuesByUuid,
    labelsByName,
  };
};

export const buildContractPulls = (
  pulls: readonly ContractPullSeed[] | undefined,
  policy: QueuePolicy,
  defaultBranchName: string,
  defaultBranchSha: string,
): PullRequestRecord[] =>
  (pulls ?? []).map((p) => {
    const baseSha = p.baseSha ?? defaultBranchSha;
    const checks: CheckRun[] = [
      {
        id: p.number * 10,
        name: "CI",
        appSlug: "github-actions",
        externalId: null,
        headSha: p.headSha,
        status: "completed",
        conclusion: "success",
      },
      ...(p.approved === true && policy.approval.appSlug !== null
        ? [
            {
              id: p.number * 100,
              name: policy.approval.checkName,
              appSlug: policy.approval.appSlug,
              externalId: `pr-${p.number}:${baseSha}`,
              headSha: p.headSha,
              status: "completed",
              conclusion: "success",
            },
          ]
        : []),
    ];
    return {
      number: p.number,
      state: "open",
      merged: false,
      draft: false,
      headRef: branchForTicket(p.ticketId, policy.branchPrefix),
      headSha: p.headSha,
      headRepo: null,
      baseRef: p.baseRef ?? defaultBranchName,
      baseSha,
      createdAt: p.createdAt,
      author: "runner[bot]",
      stack: null,
      checkRuns: loaded(checks),
      statuses: loaded({ state: "pending", total: 0 }),
      reviews: loaded([]),
    };
  });

export const seedTicketsToFakeLinear = (tickets: readonly ContractTicketSeed[], teamKey = "ENG") =>
  tickets.map((t) => ({
    id: t.id,
    title: t.title,
    ...(t.body !== undefined ? { description: t.body } : {}),
    ...(t.state !== undefined ? { state: t.state } : {}),
    teamKey,
    labels: t.labels,
    parentId: t.parentId ?? null,
    subIssueCount: t.subIssueCount ?? 0,
    blockedBy: t.blockedBy ?? [],
    ...(t.blockingOverride !== undefined ? { blockingOverride: t.blockingOverride } : {}),
    ...(t.comments !== undefined ? { comments: t.comments } : {}),
  }));
