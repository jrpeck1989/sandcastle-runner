/**
 * Local-markdown implementation of the `IssueTracker` port.
 *
 * Reads and updates lightweight Markdown ticket files with YAML frontmatter
 * from a local directory for solo/offline workflows, supporting:
 * - read-only queue preview (`createReadOnlyLocalMarkdownTracker`) with zero disk writes
 * - full read-write adapter (`createLocalMarkdownTracker`) with atomic, idempotent
 *   stage label updates and handover comments persisted under `## Comments`
 * - targeted issue list filtering with transitive `blockedBy` resolution
 * - parent specs, dependency ordering, cycle/mismatch detection, and optional
 *   lightweight branch stacking
 */
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { DependencyList, TicketDependencyRef, TicketId } from "../core/dependency-graph.ts";
import {
  DEFAULT_QUEUE_POLICY,
  planStageLabelTransition,
  type ExplicitTicketLookup,
  type HandoverPostResult,
  type IssueTracker,
  type MarkDoneResult,
  type ParentSpec,
  type PullRequestLinkResult,
  type QueuePolicy,
  type QueueSnapshot,
  type ReadOnlyIssueTracker,
  type ReadQueueSnapshotOptions,
  type StageTransitionResult,
  type TicketComment,
  type TicketStage,
  type TrackedTicket,
} from "../core/issue-tracker.ts";
import {
  appendMarkdownHandoverComment,
  parseMarkdownTicket,
  updateMarkdownTicketLabels,
  type ParsedMarkdownTicket,
} from "../core/local-markdown.ts";
import {
  loaded,
  type Evidence,
  type NativeStack,
  type PullRequestRecord,
} from "../core/pull-evidence.ts";
import type { DefaultBranchRef } from "./linear-tracker.ts";

export interface ReadOnlyLocalMarkdownTrackerOptions {
  /** Directory containing local `.md` ticket files. */
  readonly directory: string;
  readonly policy?: QueuePolicy;
  readonly defaultBranch?: DefaultBranchRef | (() => Promise<Evidence<DefaultBranchRef>>);
  /** Optional external pull request evidence provider (defaults to empty loaded list). */
  readonly pulls?: () => Promise<Evidence<readonly PullRequestRecord[]>>;
  readonly stacks?: () => Promise<Evidence<readonly NativeStack[]>>;
}

export interface LocalMarkdownTrackerOptions extends ReadOnlyLocalMarkdownTrackerOptions {
  /** Author name written to handover comment metadata (defaults to `"sandcastle-runner"`). */
  readonly handoverAuthor?: string;
  /** Optional clock for deterministic handover timestamps. */
  readonly now?: () => Date;
  /** Optional write hook for observability and testing. */
  readonly onWrite?: (filePath: string) => void;
}

interface LoadedMarkdownFile {
  readonly filePath: string;
  readonly fileName: string;
  readonly raw: string;
  readonly parsed: ParsedMarkdownTicket;
}

const DEFAULT_FALLBACK_BRANCH: DefaultBranchRef = { name: "main", sha: "0".repeat(40) };

const normalizeLookupId = (ticketId: TicketId): TicketId => {
  const trimmed = ticketId.trim();
  const numeric = /^#([1-9]\d{0,8})$/.exec(trimmed);
  return numeric?.[1] ?? trimmed;
};

const loadMarkdownDirectory = (directory: string): LoadedMarkdownFile[] => {
  const resolvedDir = resolve(directory);
  let stats;
  try {
    stats = statSync(resolvedDir);
  } catch {
    throw new Error(`Local markdown ticket directory does not exist: ${resolvedDir}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`Local markdown ticket path is not a directory: ${resolvedDir}`);
  }

  const entries = readdirSync(resolvedDir)
    .filter((name) => !name.startsWith(".") && /\.md$/i.test(name))
    .sort((a, b) => a.localeCompare(b));

  const files: LoadedMarkdownFile[] = [];
  for (const fileName of entries) {
    const filePath = join(resolvedDir, fileName);
    if (!statSync(filePath).isFile()) continue;
    const raw = readFileSync(filePath, "utf8");
    const parsed = parseMarkdownTicket(fileName, raw);
    if (parsed === null) continue;
    files.push({ filePath, fileName, raw, parsed });
  }
  return files;
};

const findTicketFile = (directory: string, ticketId: TicketId): LoadedMarkdownFile | null => {
  const normalized = normalizeLookupId(ticketId);
  const files = loadMarkdownDirectory(directory);
  return files.find((file) => file.parsed.id === normalized) ?? null;
};

const writeFileAtomically = (filePath: string, content: string, onWrite?: (path: string) => void): void => {
  const dir = resolve(filePath, "..");
  const tempPath = join(dir, `.${basename(filePath)}.${randomUUID()}.tmp`);
  writeFileSync(tempPath, content, "utf8");
  renameSync(tempPath, filePath);
  onWrite?.(filePath);
};

const resolveDefaultBranch = async (
  source: ReadOnlyLocalMarkdownTrackerOptions["defaultBranch"],
): Promise<Evidence<DefaultBranchRef>> => {
  if (source === undefined) return loaded(DEFAULT_FALLBACK_BRANCH);
  if (typeof source === "function") return source();
  return loaded(source);
};

const toDependencyRef = (
  id: TicketId,
  byId: ReadonlyMap<TicketId, ParsedMarkdownTicket>,
): TicketDependencyRef => {
  const target = byId.get(id);
  return {
    id,
    displayId: target?.displayId ?? (/^[0-9]+$/.test(id) ? `#${id}` : id),
    externalScope: null,
    state: target?.state ?? "open",
  };
};

/**
 * Creates a strictly read-only local-markdown `IssueTracker` suitable for
 * offline `preview` and pre-claim inspection. Performs zero disk writes.
 */
export const createReadOnlyLocalMarkdownTracker = (
  options: ReadOnlyLocalMarkdownTrackerOptions,
): ReadOnlyIssueTracker => {
  const resolvedDir = resolve(options.directory);
  const defaultPolicy = options.policy ?? DEFAULT_QUEUE_POLICY;

  return {
    trackerType: "local-markdown",

    async readQueueSnapshot(readOptions: ReadQueueSnapshotOptions = {}): Promise<QueueSnapshot> {
      const policy = readOptions.policy ?? defaultPolicy;
      const loadedFiles = loadMarkdownDirectory(resolvedDir);
      const byId = new Map<TicketId, ParsedMarkdownTicket>();
      for (const file of loadedFiles) {
        if (!byId.has(file.parsed.id)) {
          byId.set(file.parsed.id, file.parsed);
        }
      }

      const explicitId =
        readOptions.explicitTicketId !== undefined && readOptions.explicitTicketId !== null
          ? normalizeLookupId(readOptions.explicitTicketId)
          : null;
      let explicitLookup: ExplicitTicketLookup | null = null;
      if (explicitId !== null) {
        const found = byId.get(explicitId);
        explicitLookup =
          found !== undefined
            ? { id: found.id, displayId: found.displayId, status: "found" }
            : {
                id: explicitId,
                displayId: /^[0-9]+$/.test(explicitId) ? `#${explicitId}` : explicitId,
                status: "not-found",
                detail: `local ticket ${explicitId} does not exist in ${resolvedDir}`,
              };
      }

      const targets = (readOptions.targetTicketIds ?? [])
        .map(normalizeLookupId)
        .filter((id) => id !== "");

      let includedIds: Set<TicketId> | null = null;
      if (targets.length > 0) {
        includedIds = new Set<TicketId>();
        const queue: TicketId[] = [...targets];
        if (explicitId !== null && byId.has(explicitId)) queue.push(explicitId);
        while (queue.length > 0) {
          const id = queue.shift();
          if (id === undefined || includedIds.has(id)) continue;
          const ticket = byId.get(id);
          if (ticket === undefined) {
            throw new Error(`Local markdown ticket not found: ${id}`);
          }
          includedIds.add(id);
          for (const blockerId of ticket.blockedBy) {
            if (!includedIds.has(blockerId) && byId.has(blockerId)) {
              queue.push(blockerId);
            }
          }
        }
      }

      const selectedFiles =
        includedIds === null ? loadedFiles : loadedFiles.filter((file) => includedIds.has(file.parsed.id));

      const childCounts = new Map<TicketId, number>();
      const derivedBlocking = new Map<TicketId, TicketId[]>();
      for (const file of selectedFiles) {
        const ticket = file.parsed;
        if (ticket.parentId !== null) {
          childCounts.set(ticket.parentId, (childCounts.get(ticket.parentId) ?? 0) + 1);
        }
        for (const blockerId of ticket.blockedBy) {
          const list = derivedBlocking.get(blockerId) ?? [];
          if (!list.includes(ticket.id)) list.push(ticket.id);
          derivedBlocking.set(blockerId, list);
        }
      }

      const tickets: TrackedTicket[] = selectedFiles.map((file) => {
        const ticket = file.parsed;
        const blockedBy: DependencyList = {
          status: "loaded",
          items: ticket.blockedBy.map((id) => toDependencyRef(id, byId)),
        };
        const blockingIds = ticket.explicitBlocking ?? derivedBlocking.get(ticket.id) ?? [];
        const blocking: DependencyList = {
          status: "loaded",
          items: blockingIds.map((id) => toDependencyRef(id, byId)),
        };
        return {
          id: ticket.id,
          displayId: ticket.displayId,
          title: ticket.title,
          state: ticket.state,
          labels: ticket.labels,
          parentId: ticket.parentId,
          subIssueCount: Math.max(ticket.explicitSubIssueCount ?? 0, childCounts.get(ticket.id) ?? 0),
          body: ticket.body,
          blockedBy,
          blocking,
          ...(ticket.branchName !== null ? { branchName: ticket.branchName } : {}),
          ...(ticket.branchSha !== null ? { branchSha: ticket.branchSha } : {}),
          ...(ticket.url !== null ? { url: ticket.url } : { url: file.filePath }),
        };
      });

      const defaultBranch = await resolveDefaultBranch(options.defaultBranch);
      const pulls = options.pulls !== undefined ? await options.pulls() : loaded<readonly PullRequestRecord[]>([]);
      const stacks = options.stacks !== undefined ? await options.stacks() : loaded<readonly NativeStack[]>([]);

      return {
        trackerType: "local-markdown",
        scope: resolvedDir,
        tickets,
        explicit: explicitLookup,
        defaultBranch,
        pulls,
        stacks,
        policy,
      };
    },

    readComments(ticketId: TicketId): Promise<readonly TicketComment[]> {
      const found = findTicketFile(resolvedDir, ticketId);
      if (found === null) {
        return Promise.reject(new Error(`Local markdown ticket not found: ${ticketId}`));
      }
      return Promise.resolve(found.parsed.comments);
    },

    readParentSpec(parentId: TicketId): Promise<ParentSpec | null> {
      const found = findTicketFile(resolvedDir, parentId);
      if (found === null) return Promise.resolve(null);
      return Promise.resolve({
        id: found.parsed.id,
        displayId: found.parsed.displayId,
        title: found.parsed.title,
        body: found.parsed.body,
      });
    },
  };
};

/**
 * Creates a full read-write local-markdown `IssueTracker` adapter supporting
 * idempotent stage label updates and handover comments persisted to disk.
 */
export const createLocalMarkdownTracker = (options: LocalMarkdownTrackerOptions): IssueTracker => {
  const resolvedDir = resolve(options.directory);
  const policy = options.policy ?? DEFAULT_QUEUE_POLICY;
  const handoverAuthor = options.handoverAuthor ?? "sandcastle-runner";
  const now = options.now ?? (() => new Date());
  const reader = createReadOnlyLocalMarkdownTracker({ ...options, directory: resolvedDir, policy });

  return {
    ...reader,

    setStage(ticketId: TicketId, stage: TicketStage | null): Promise<StageTransitionResult> {
      const found = findTicketFile(resolvedDir, ticketId);
      if (found === null) {
        return Promise.reject(new Error(`Local markdown ticket not found: ${ticketId}`));
      }
      const plan = planStageLabelTransition(found.parsed.labels, stage, policy.labels);
      if (!plan.changed) {
        return Promise.resolve({
          ticketId: found.parsed.id,
          stage,
          changed: false,
          addedLabels: [],
          removedLabels: [],
        });
      }
      const updated = updateMarkdownTicketLabels(found.raw, plan.nextLabels);
      writeFileAtomically(found.filePath, updated, options.onWrite);
      return Promise.resolve({
        ticketId: found.parsed.id,
        stage,
        changed: true,
        addedLabels: plan.addedLabels,
        removedLabels: plan.removedLabels,
      });
    },

    postHandover(ticketId: TicketId, body: string): Promise<HandoverPostResult> {
      const found = findTicketFile(resolvedDir, ticketId);
      if (found === null) {
        return Promise.reject(new Error(`Local markdown ticket not found: ${ticketId}`));
      }
      const commentId = `handover-${randomUUID()}`;
      const updated = appendMarkdownHandoverComment(found.raw, {
        id: commentId,
        author: handoverAuthor,
        authorIsBot: true,
        association: "OWNER",
        body,
        createdAt: now().toISOString(),
      });
      writeFileAtomically(found.filePath, updated, options.onWrite);
      return Promise.resolve({
        ticketId: found.parsed.id,
        commentId,
        url: found.filePath,
      });
    },

    linkPullRequest(ticketId: TicketId): Promise<PullRequestLinkResult> {
      return Promise.resolve({ ticketId: normalizeLookupId(ticketId), linked: false });
    },

    markDone(ticketId: TicketId): Promise<MarkDoneResult> {
      return Promise.resolve({
        ticketId: normalizeLookupId(ticketId),
        changed: false,
        addedLabels: [],
        removedLabels: [],
      });
    },
  };
};
