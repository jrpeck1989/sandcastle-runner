/**
 * Thin Linear GraphQL HTTP transport and typed operations.
 *
 * Enforces Linear API specifics:
 * - bare `Authorization: <LINEAR_API_KEY>` header (no `Bearer ` prefix)
 * - HTTP status check before `res.json()` so HTML 401/502 errors surface cleanly
 * - strict `{ id, uuid }` separation because mutations require internal UUIDs
 * - `inverseRelations` reads `n.issue.identifier` (blocker source, never `relatedIssue`)
 * - resilient parent fallback when `parent` selection fails
 * - race-safe `ensureLinearLabel` re-querying on duplicate error or null response
 */
import type { TicketComment } from "../core/issue-tracker.ts";
import { isRecord } from "../core/primitives.ts";

export const LINEAR_API_URL = "https://api.linear.app/graphql";
const MAX_LINEAR_PAGES = 50;

export type LinearGraphQLRequest = <T>(query: string, variables?: Readonly<Record<string, unknown>>) => Promise<T>;

export interface LinearTransportOptions {
  readonly apiUrl?: string;
  readonly fetchFn?: typeof fetch;
}

export interface LinearIssueRef {
  /** Human identifier (e.g. `"ENG-250"`), used for logs, display, branches, and error messages. */
  readonly id: string;
  /** Internal Linear UUID, required by mutations (`issueUpdate`, `commentCreate`). */
  readonly uuid: string;
}

export interface LinearLabelNode {
  readonly id: string;
  readonly name: string;
}

export interface LinearParentNode {
  readonly id: string;
  readonly title: string;
  readonly description: string;
}

export interface LinearRelationTarget {
  readonly id: string;
  readonly stateType: string | null;
}

export interface LinearIssueRecord extends LinearIssueRef {
  readonly title: string;
  readonly url: string;
  readonly description: string;
  readonly stateType: string | null;
  readonly teamKey: string | null;
  readonly labels: readonly LinearLabelNode[];
  readonly parent: LinearParentNode | null;
  readonly subIssueCount: number;
  readonly branchName: string | null;
  readonly parentFetchFailed: boolean;
  /** Present when embedded by team listing query. */
  readonly blockers?: readonly LinearRelationTarget[];
  /** Present when outgoing `relations` were returned by the API. */
  readonly blocking?: readonly LinearRelationTarget[];
}

const operationName = (query: string): string =>
  /\b(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "anonymous operation";

const isMutationQuery = (query: string): boolean => /^\s*mutation\b/.test(query.replace(/^\s*#.*$/gm, ""));

const createTransport = (
  apiKey: string,
  allowMutations: boolean,
  options: LinearTransportOptions = {},
): LinearGraphQLRequest => {
  const key = apiKey.trim();
  if (key === "") {
    throw new Error("Linear API key must be non-empty.");
  }
  const apiUrl = options.apiUrl ?? LINEAR_API_URL;
  const fetchFn = options.fetchFn ?? fetch;

  return async <T>(query: string, variables: Readonly<Record<string, unknown>> = {}): Promise<T> => {
    const op = operationName(query);
    if (!allowMutations && isMutationQuery(query)) {
      throw new Error(`Refusing to execute GraphQL mutation "${op}" on a read-only Linear transport.`);
    }

    const res = await fetchFn(apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Linear personal API keys require bare Authorization without "Bearer ".
        Authorization: key,
      },
      body: JSON.stringify({ query, variables }),
    });

    // Check status before parsing JSON: 401/502 responses often return HTML.
    if (!res.ok) {
      throw new Error(
        `Linear API request failed: HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""} (operation: ${op})`,
      );
    }

    const json = (await res.json()) as { data?: T; errors?: unknown[] };
    if (Array.isArray(json.errors) && json.errors.length > 0) {
      throw new Error(`Linear API error (operation: ${op}): ${JSON.stringify(json.errors)}`);
    }
    if (json.data === undefined) {
      throw new Error(`Linear API returned no data (operation: ${op}).`);
    }
    return json.data;
  };
};

/** Creates a strictly read-only Linear GraphQL transport that refuses any mutation. */
export const createLinearReadOnlyTransport = (
  apiKey: string,
  options: LinearTransportOptions = {},
): LinearGraphQLRequest => createTransport(apiKey, false, options);

/** Creates a full read-write Linear GraphQL transport. */
export const createLinearTransport = (
  apiKey: string,
  options: LinearTransportOptions = {},
): LinearGraphQLRequest => createTransport(apiKey, true, options);

interface RawPageInfo {
  readonly hasNextPage?: boolean;
  readonly endCursor?: string | null;
}

interface RawRelationNode {
  readonly type?: string;
  readonly issue?: { readonly identifier?: string; readonly state?: { readonly type?: string | null } | null } | null;
  readonly relatedIssue?: { readonly identifier?: string; readonly state?: { readonly type?: string | null } | null } | null;
}

interface RawIssue {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly url?: string | null;
  readonly description?: string | null;
  readonly branchName?: string | null;
  readonly state?: { readonly name?: string | null; readonly type?: string | null } | null;
  readonly team?: { readonly key?: string | null } | null;
  readonly labels?: { readonly nodes?: readonly { readonly id: string; readonly name: string }[] } | null;
  readonly parent?: {
    readonly identifier: string;
    readonly title: string;
    readonly description?: string | null;
  } | null;
  readonly children?: { readonly nodes?: readonly { readonly id: string }[] } | null;
  readonly inverseRelations?: { readonly nodes?: readonly RawRelationNode[]; readonly pageInfo?: RawPageInfo } | null;
  readonly relations?: { readonly nodes?: readonly RawRelationNode[]; readonly pageInfo?: RawPageInfo } | null;
}

const parseInverseBlockers = (nodes: readonly RawRelationNode[] | undefined): LinearRelationTarget[] => {
  if (nodes === undefined) return [];
  const results: LinearRelationTarget[] = [];
  for (const node of nodes) {
    // In Linear's IssueRelation, `issue` is the SOURCE ("blocks") and `relatedIssue`
    // is the TARGET ("blocked by"). Inside `inverseRelations`, the blocker is `node.issue`.
    if (node.type === "blocks" && typeof node.issue?.identifier === "string" && node.issue.identifier !== "") {
      results.push({
        id: node.issue.identifier,
        stateType: typeof node.issue.state?.type === "string" ? node.issue.state.type : null,
      });
    }
  }
  return results;
};

const parseOutgoingBlocking = (nodes: readonly RawRelationNode[] | undefined): LinearRelationTarget[] => {
  if (nodes === undefined) return [];
  const results: LinearRelationTarget[] = [];
  for (const node of nodes) {
    if (node.type === "blocks" && typeof node.relatedIssue?.identifier === "string" && node.relatedIssue.identifier !== "") {
      results.push({
        id: node.relatedIssue.identifier,
        stateType: typeof node.relatedIssue.state?.type === "string" ? node.relatedIssue.state.type : null,
      });
    }
  }
  return results;
};

const toLinearIssueRecord = (raw: RawIssue, parentFetchFailed = false): LinearIssueRecord => {
  const blockers = raw.inverseRelations?.nodes !== undefined ? parseInverseBlockers(raw.inverseRelations.nodes) : undefined;
  const blocking = raw.relations?.nodes !== undefined ? parseOutgoingBlocking(raw.relations.nodes) : undefined;
  const labelNodes = raw.labels?.nodes ?? [];
  return {
    id: raw.identifier,
    uuid: raw.id,
    title: raw.title,
    url: typeof raw.url === "string" ? raw.url : "",
    description: typeof raw.description === "string" ? raw.description : "",
    stateType: typeof raw.state?.type === "string" ? raw.state.type : null,
    teamKey: typeof raw.team?.key === "string" ? raw.team.key : null,
    labels: labelNodes.map((l) => ({ id: l.id, name: l.name })),
    parent:
      raw.parent !== undefined && raw.parent !== null
        ? {
            id: raw.parent.identifier,
            title: raw.parent.title,
            description: typeof raw.parent.description === "string" ? raw.parent.description : "",
          }
        : null,
    subIssueCount: Array.isArray(raw.children?.nodes) ? raw.children.nodes.length : 0,
    branchName: typeof raw.branchName === "string" && raw.branchName.trim() !== "" ? raw.branchName.trim() : null,
    parentFetchFailed,
    ...(blockers !== undefined ? { blockers } : {}),
    ...(blocking !== undefined ? { blocking } : {}),
  };
};

const GET_ISSUE_WITH_PARENT_QUERY = `query GetIssue($id: String!) {
  issue(id: $id) {
    id
    identifier
    title
    url
    description
    branchName
    state { name type }
    team { key }
    labels { nodes { id name } }
    children(first: 10) { nodes { id } }
    parent { identifier title description }
  }
}`;

const GET_ISSUE_WITHOUT_PARENT_QUERY = `query GetIssue($id: String!) {
  issue(id: $id) {
    id
    identifier
    title
    url
    description
    branchName
    state { name type }
    team { key }
    labels { nodes { id name } }
    children(first: 10) { nodes { id } }
  }
}`;

/**
 * Fetches a Linear issue by identifier or UUID. If selecting `parent` fails
 * (permissions, deleted relation, transient API error), retries without `parent`
 * and sets `parentFetchFailed: true`. Returns `null` when the issue does not exist.
 */
export const fetchLinearIssue = async (
  request: LinearGraphQLRequest,
  identifier: string,
): Promise<LinearIssueRecord | null> => {
  try {
    const data = await request<{ issue: RawIssue | null }>(GET_ISSUE_WITH_PARENT_QUERY, { id: identifier });
    return data.issue === null ? null : toLinearIssueRecord(data.issue, false);
  } catch {
    const fallback = await request<{ issue: RawIssue | null }>(GET_ISSUE_WITHOUT_PARENT_QUERY, { id: identifier });
    return fallback.issue === null ? null : toLinearIssueRecord(fallback.issue, true);
  }
};

export interface LinearRelationsResult {
  readonly blockedBy: readonly LinearRelationTarget[];
  /** Null when the response did not include outgoing `relations`. */
  readonly blocking: readonly LinearRelationTarget[] | null;
}

const GET_RELATIONS_QUERY = `query GetRelations($id: String!, $inverseAfter: String, $relationsAfter: String) {
  issue(id: $id) {
    inverseRelations(first: 50, after: $inverseAfter) {
      nodes { type issue { identifier state { type } } }
      pageInfo { hasNextPage endCursor }
    }
    relations(first: 50, after: $relationsAfter) {
      nodes { type relatedIssue { identifier state { type } } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const GET_BLOCKERS_QUERY = `query GetBlockers($id: String!, $after: String) {
  issue(id: $id) {
    inverseRelations(first: 50, after: $after) {
      nodes { type issue { identifier state { type } } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

/** Fetches blocker identifiers from `inverseRelations`, reading `n.issue.identifier` (never `relatedIssue`). */
export const fetchLinearBlockerRefs = async (
  request: LinearGraphQLRequest,
  identifier: string,
): Promise<readonly LinearRelationTarget[]> => {
  const results: LinearRelationTarget[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_LINEAR_PAGES; page += 1) {
    const data: {
      issue: { inverseRelations?: { nodes?: readonly RawRelationNode[]; pageInfo?: RawPageInfo } | null } | null;
    } = await request<{
      issue: { inverseRelations?: { nodes?: readonly RawRelationNode[]; pageInfo?: RawPageInfo } | null } | null;
    }>(GET_BLOCKERS_QUERY, { id: identifier, after });
    if (data.issue === null) {
      throw new Error(`Linear issue not found: ${identifier}`);
    }
    results.push(...parseInverseBlockers(data.issue.inverseRelations?.nodes));
    const pageInfo: RawPageInfo | undefined = data.issue.inverseRelations?.pageInfo;
    if (pageInfo?.hasNextPage !== true || typeof pageInfo.endCursor !== "string" || pageInfo.endCursor === "") {
      break;
    }
    after = pageInfo.endCursor;
  }
  return results;
};

/** Fetches both incoming blockers (`inverseRelations`) and outgoing `relations` for an issue. */
export const fetchLinearIssueRelations = async (
  request: LinearGraphQLRequest,
  identifier: string,
): Promise<LinearRelationsResult> => {
  const blockedBy: LinearRelationTarget[] = [];
  const blocking: LinearRelationTarget[] = [];
  let hasOutgoingField = false;
  let inverseAfter: string | null = null;
  let relationsAfter: string | null = null;
  let inverseDone = false;
  let relationsDone = false;

  for (let page = 0; page < MAX_LINEAR_PAGES; page += 1) {
    const data: {
      issue: {
        inverseRelations?: { nodes?: readonly RawRelationNode[]; pageInfo?: RawPageInfo } | null;
        relations?: { nodes?: readonly RawRelationNode[]; pageInfo?: RawPageInfo } | null;
      } | null;
    } = await request<{
      issue: {
        inverseRelations?: { nodes?: readonly RawRelationNode[]; pageInfo?: RawPageInfo } | null;
        relations?: { nodes?: readonly RawRelationNode[]; pageInfo?: RawPageInfo } | null;
      } | null;
    }>(GET_RELATIONS_QUERY, { id: identifier, inverseAfter, relationsAfter });
    if (data.issue === null) {
      throw new Error(`Linear issue not found: ${identifier}`);
    }

    if (!inverseDone) {
      blockedBy.push(...parseInverseBlockers(data.issue.inverseRelations?.nodes));
      const invPage: RawPageInfo | undefined = data.issue.inverseRelations?.pageInfo;
      if (invPage?.hasNextPage === true && typeof invPage.endCursor === "string" && invPage.endCursor !== "") {
        inverseAfter = invPage.endCursor;
      } else {
        inverseDone = true;
      }
    }

    if (!relationsDone) {
      if (data.issue.relations?.nodes !== undefined) {
        hasOutgoingField = true;
        blocking.push(...parseOutgoingBlocking(data.issue.relations.nodes));
      }
      const relPage: RawPageInfo | undefined = data.issue.relations?.pageInfo;
      if (relPage?.hasNextPage === true && typeof relPage.endCursor === "string" && relPage.endCursor !== "") {
        relationsAfter = relPage.endCursor;
      } else {
        relationsDone = true;
      }
    }

    if (inverseDone && relationsDone) break;
  }

  return {
    blockedBy,
    blocking: hasOutgoingField ? blocking : null,
  };
};

const GET_TEAM_ISSUES_QUERY = `query GetTeamIssues($teamKey: String!, $after: String) {
  issues(filter: { team: { key: { eq: $teamKey } } }, first: 50, after: $after) {
    nodes {
      id
      identifier
      title
      url
      description
      branchName
      state { name type }
      team { key }
      labels { nodes { id name } }
      children(first: 10) { nodes { id } }
      parent { identifier title description }
      inverseRelations(first: 50) {
        nodes { type issue { identifier state { type } } }
        pageInfo { hasNextPage endCursor }
      }
      relations(first: 50) {
        nodes { type relatedIssue { identifier state { type } } }
        pageInfo { hasNextPage endCursor }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

/** Paginates all issues belonging to a Linear team key. */
export const fetchLinearTeamIssues = async (
  request: LinearGraphQLRequest,
  teamKey: string,
): Promise<readonly LinearIssueRecord[]> => {
  const results: LinearIssueRecord[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_LINEAR_PAGES; page += 1) {
    const data: { issues: { nodes: readonly RawIssue[]; pageInfo?: RawPageInfo } } = await request<{
      issues: { nodes: readonly RawIssue[]; pageInfo?: RawPageInfo };
    }>(GET_TEAM_ISSUES_QUERY, { teamKey, after });
    for (const raw of data.issues.nodes) {
      results.push(toLinearIssueRecord(raw, false));
    }
    const pageInfo: RawPageInfo | undefined = data.issues.pageInfo;
    if (pageInfo?.hasNextPage !== true || typeof pageInfo.endCursor !== "string" || pageInfo.endCursor === "") {
      break;
    }
    after = pageInfo.endCursor;
  }
  return results;
};

interface RawCommentNode {
  readonly id?: string | null;
  readonly body?: string | null;
  readonly createdAt?: string | null;
  readonly user?: { readonly name?: string | null; readonly guest?: boolean | null } | null;
  readonly botActor?: { readonly name?: string | null } | null;
}

const GET_COMMENTS_QUERY = `query GetComments($id: String!, $after: String) {
  issue(id: $id) {
    comments(first: 100, after: $after) {
      nodes {
        id
        body
        createdAt
        user { name guest }
        botActor { name }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

/** Paginates comments for a Linear issue and maps them onto tracker-agnostic `TicketComment`s. */
export const fetchLinearComments = async (
  request: LinearGraphQLRequest,
  identifier: string,
): Promise<readonly TicketComment[]> => {
  const comments: TicketComment[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_LINEAR_PAGES; page += 1) {
    const data: {
      issue: { comments: { nodes: readonly RawCommentNode[]; pageInfo?: RawPageInfo } } | null;
    } = await request<{
      issue: { comments: { nodes: readonly RawCommentNode[]; pageInfo?: RawPageInfo } } | null;
    }>(GET_COMMENTS_QUERY, { id: identifier, after });
    if (data.issue === null) {
      throw new Error(`Linear issue not found: ${identifier}`);
    }
    for (const node of data.issue.comments.nodes) {
      const hasBotActor = isRecord(node.botActor);
      const hasUser = isRecord(node.user);
      const authorIsBot = hasBotActor || !hasUser;
      const isGuest = hasUser && node.user.guest === true;
      const author =
        (hasUser && typeof node.user.name === "string" && node.user.name !== "" ? node.user.name : null) ??
        (hasBotActor && typeof node.botActor.name === "string" && node.botActor.name !== "" ? node.botActor.name : null) ??
        "unknown";
      comments.push({
        ...(typeof node.id === "string" && node.id !== "" ? { id: node.id } : {}),
        author,
        authorIsBot,
        association: authorIsBot || isGuest ? "NONE" : "MEMBER",
        body: typeof node.body === "string" ? node.body : "",
        createdAt: typeof node.createdAt === "string" ? node.createdAt : "",
      });
    }
    const pageInfo: RawPageInfo | undefined = data.issue.comments.pageInfo;
    if (pageInfo?.hasNextPage !== true || typeof pageInfo.endCursor !== "string" || pageInfo.endCursor === "") {
      break;
    }
    after = pageInfo.endCursor;
  }
  return comments;
};

export interface LinearTeamNode {
  readonly id: string;
  readonly key: string;
}

const LIST_TEAMS_QUERY = `query ListTeams($after: String) {
  teams(first: 50, after: $after) {
    nodes { id key }
    pageInfo { hasNextPage endCursor }
  }
}`;

/** Paginates all teams visible in the Linear workspace. */
export const fetchLinearTeams = async (request: LinearGraphQLRequest): Promise<readonly LinearTeamNode[]> => {
  const results: LinearTeamNode[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_LINEAR_PAGES; page += 1) {
    const data: { teams: { nodes: readonly LinearTeamNode[]; pageInfo?: RawPageInfo } } = await request<{
      teams: { nodes: readonly LinearTeamNode[]; pageInfo?: RawPageInfo };
    }>(LIST_TEAMS_QUERY, { after });
    for (const node of data.teams.nodes) {
      results.push({ id: node.id, key: node.key });
    }
    const pageInfo: RawPageInfo | undefined = data.teams.pageInfo;
    if (pageInfo?.hasNextPage !== true || typeof pageInfo.endCursor !== "string" || pageInfo.endCursor === "") {
      break;
    }
    after = pageInfo.endCursor;
  }
  return results;
};

const GET_TEAM_QUERY = `query GetTeam($key: String!) {
  teams(filter: { key: { eq: $key } }) {
    nodes { id }
  }
}`;

export const fetchLinearTeamId = async (request: LinearGraphQLRequest, teamKey: string): Promise<string> => {
  const data = await request<{ teams: { nodes: readonly { readonly id: string }[] } }>(GET_TEAM_QUERY, { key: teamKey });
  const team = data.teams.nodes[0];
  if (team === undefined) {
    throw new Error(`Linear team not found for key: ${teamKey}`);
  }
  return team.id;
};

const FIND_LABEL_QUERY = `query FindLabel($teamId: ID!, $name: String!) {
  issueLabels(filter: { team: { id: { eq: $teamId } }, name: { eq: $name } }) {
    nodes { id }
  }
}`;

const CREATE_LABEL_MUTATION = `mutation CreateLabel($teamId: String!, $name: String!, $color: String!) {
  issueLabelCreate(input: { teamId: $teamId, name: $name, color: $color }) {
    issueLabel { id }
  }
}`;

/**
 * Finds or creates a Linear team label safely under concurrent writers.
 * Re-queries on both thrown duplicate errors and HTTP 200 `{ issueLabel: null }` responses.
 */
export const ensureLinearLabel = async (
  request: LinearGraphQLRequest,
  teamId: string,
  name: string,
  color: string,
): Promise<string> => {
  const existing = await request<{ issueLabels: { nodes: readonly { readonly id: string }[] } }>(FIND_LABEL_QUERY, {
    teamId,
    name,
  });
  const found = existing.issueLabels.nodes[0];
  if (found !== undefined) return found.id;

  let createError: unknown = null;
  try {
    const created = await request<{ issueLabelCreate: { issueLabel?: { readonly id: string } | null } }>(
      CREATE_LABEL_MUTATION,
      { teamId, name, color },
    );
    const createdId = created.issueLabelCreate.issueLabel?.id;
    if (createdId !== undefined && createdId !== "") return createdId;
  } catch (error: unknown) {
    createError = error;
  }

  // Re-query to handle concurrent label creation races.
  const retry = await request<{ issueLabels: { nodes: readonly { readonly id: string }[] } }>(FIND_LABEL_QUERY, {
    teamId,
    name,
  });
  const retryFound = retry.issueLabels.nodes[0];
  if (retryFound !== undefined) return retryFound.id;

  if (createError !== null) {
    const cause =
      createError instanceof Error
        ? createError.message
        : typeof createError === "string"
          ? createError
          : JSON.stringify(createError);
    throw new Error(`Linear issueLabelCreate failed for team ${teamId}, label ${name}: ${cause}`);
  }
  throw new Error(`Linear issueLabelCreate returned no label id for team ${teamId}, label ${name}`);
};

const SET_LABELS_MUTATION = `mutation SetLabels($id: String!, $labelIds: [String!]!) {
  issueUpdate(id: $id, input: { labelIds: $labelIds }) {
    success
  }
}`;

/** Replaces an issue's labels using its internal UUID (never human identifier). */
export const setLinearIssueLabelIds = async (
  request: LinearGraphQLRequest,
  ref: LinearIssueRef,
  labelIds: readonly string[],
): Promise<void> => {
  const result = await request<{ issueUpdate: { success: boolean } }>(SET_LABELS_MUTATION, {
    id: ref.uuid,
    labelIds,
  });
  if (!result.issueUpdate.success) {
    throw new Error(`Linear issueUpdate failed (labels) for ${ref.id}`);
  }
};

const ADD_COMMENT_MUTATION = `mutation AddComment($issueId: String!, $body: String!) {
  commentCreate(input: { issueId: $issueId, body: $body }) {
    success
    comment { id url }
  }
}`;

/** Posts a comment on a Linear issue using its internal UUID (never human identifier). */
export const addLinearComment = async (
  request: LinearGraphQLRequest,
  ref: LinearIssueRef,
  body: string,
): Promise<{ readonly commentId?: string; readonly url?: string }> => {
  const result = await request<{
    commentCreate: { success: boolean; comment?: { readonly id?: string | null; readonly url?: string | null } | null };
  }>(ADD_COMMENT_MUTATION, {
    issueId: ref.uuid,
    body,
  });
  if (!result.commentCreate.success) {
    throw new Error(`Linear commentCreate failed for ${ref.id}`);
  }
  const commentId = result.commentCreate.comment?.id ?? undefined;
  const url = result.commentCreate.comment?.url ?? undefined;
  return {
    ...(commentId !== undefined && commentId !== "" ? { commentId } : {}),
    ...(url !== undefined && url !== "" ? { url } : {}),
  };
};

const CREATE_ATTACHMENT_MUTATION = `mutation CreateAttachment($issueId: String!, $url: String!, $title: String!) {
  attachmentCreate(input: { issueId: $issueId, url: $url, title: $title }) {
    success
    attachment { id url }
  }
}`;

export interface LinearAttachmentInput {
  readonly url: string;
  readonly title: string;
}

export interface LinearAttachmentResult {
  readonly attachmentId?: string;
  readonly url?: string;
}

/**
 * Idempotently attaches a URL to a Linear issue using its internal UUID
 * (never human identifier). Linear deduplicates attachments on `(issueId, url)`.
 */
export const createLinearAttachment = async (
  request: LinearGraphQLRequest,
  ref: LinearIssueRef,
  input: LinearAttachmentInput,
): Promise<LinearAttachmentResult> => {
  const url = input.url.trim();
  const title = input.title.trim();
  if (url === "") {
    throw new Error(`Linear attachmentCreate requires a non-empty URL for ${ref.id}`);
  }
  if (title === "") {
    throw new Error(`Linear attachmentCreate requires a non-empty title for ${ref.id}`);
  }
  const result = await request<{
    attachmentCreate: {
      success: boolean;
      attachment?: { readonly id?: string | null; readonly url?: string | null } | null;
    };
  }>(CREATE_ATTACHMENT_MUTATION, {
    issueId: ref.uuid,
    url,
    title,
  });
  if (!result.attachmentCreate.success) {
    throw new Error(`Linear attachmentCreate failed for ${ref.id}`);
  }
  const attachmentId = result.attachmentCreate.attachment?.id ?? undefined;
  const attachedUrl = result.attachmentCreate.attachment?.url ?? undefined;
  return {
    ...(attachmentId !== undefined && attachmentId !== "" ? { attachmentId } : {}),
    ...(attachedUrl !== undefined && attachedUrl !== "" ? { url: attachedUrl } : {}),
  };
};
