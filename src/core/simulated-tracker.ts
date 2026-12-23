/**
 * Pure in-memory `IssueTracker` double for simulations and engine tests.
 *
 * Exposes a structurally branded `SimulatedRepositoryWriter<IssueTrackerWriter>`
 * so it can ONLY be accepted in `simulated` mode and never in `live` mode.
 */
import { brandSimulatedWriter, type SimulatedRepositoryWriter } from "./claim-gate.ts";
import type { TicketId } from "./dependency-graph.ts";
import {
  DEFAULT_QUEUE_POLICY,
  planStageLabelTransition,
  stageLabelFor,
  type HandoverPostResult,
  type IssueTracker,
  type IssueTrackerWriter,
  type MarkDoneResult,
  type ParentSpec,
  type PullRequestLinkInput,
  type PullRequestLinkResult,
  type QueuePolicy,
  type QueueSnapshot,
  type ReadQueueSnapshotOptions,
  type StageTransitionResult,
  type TicketComment,
  type TicketStage,
  type TrackedTicket,
} from "./issue-tracker.ts";
import { loaded, type NativeStack, type PullRequestRecord } from "./pull-evidence.ts";

export const SIMULATED_BOT_AUTHOR = "sandcastle-runner[bot]";
const FIRST_COMMENT_AT = Date.UTC(2026, 11, 17, 12, 0, 0);

export interface SimulatedTrackerOptions {
  readonly scope: string;
  readonly tickets: readonly TrackedTicket[];
  readonly policy?: QueuePolicy;
  readonly pulls?: readonly PullRequestRecord[];
  readonly stacks?: readonly NativeStack[];
  readonly comments?: Readonly<Record<string, readonly TicketComment[]>>;
  readonly defaultBranch: () => Promise<{ readonly name: string; readonly sha: string }>;
}

export interface SimulatedTracker extends IssueTracker {
  /** Branded simulated writer structurally bound to `mode: "simulated"`. */
  readonly writer: SimulatedRepositoryWriter<IssueTrackerWriter>;
  readonly ticket: (id: TicketId) => TrackedTicket | undefined;
  readonly labels: (id: TicketId) => readonly string[];
  /** Comment bodies posted by the runner on a ticket, oldest first. */
  readonly posted: (id: TicketId) => readonly string[];
  /** Pull requests idempotently linked onto a ticket. */
  readonly linkedPulls: (id: TicketId) => readonly { readonly id: string; readonly url: string; readonly title?: string }[];
  /** Ordered log of every tracker mutation (stage updates, links, and comments). */
  readonly writeLog: readonly string[];
  readonly update: (id: TicketId, change: (ticket: TrackedTicket) => TrackedTicket) => void;
  readonly setPulls: (pulls: readonly PullRequestRecord[], stacks?: readonly NativeStack[]) => void;
}

export const createSimulatedTracker = (options: SimulatedTrackerOptions): SimulatedTracker => {
  const policy = options.policy ?? DEFAULT_QUEUE_POLICY;
  const tickets = new Map<TicketId, TrackedTicket>(options.tickets.map((ticket) => [ticket.id, ticket]));
  const comments = new Map<TicketId, TicketComment[]>(
    Object.entries(options.comments ?? {}).map(([id, list]) => [id, [...list]]),
  );
  const links = new Map<TicketId, { id: string; url: string; title?: string }[]>();
  let pulls = [...(options.pulls ?? [])];
  let stacks = [...(options.stacks ?? [])];
  const writeLog: string[] = [];
  let clockTick = 0;
  let linkSeq = 0;

  const mustFind = (id: TicketId): TrackedTicket => {
    const found = tickets.get(id);
    if (found === undefined) {
      throw new Error(`Ticket "${id}" does not exist in the simulated tracker`);
    }
    return found;
  };

  const setStage = (ticketId: TicketId, stage: TicketStage | null): Promise<StageTransitionResult> => {
    const current = mustFind(ticketId);
    const plan = planStageLabelTransition(current.labels, stage, policy.labels);
    tickets.set(ticketId, { ...current, labels: plan.nextLabels });
    const stageText = stage === null ? "none" : stageLabelFor(stage, policy.labels);
    writeLog.push(`label ${current.displayId} ${stageText}`);
    return Promise.resolve({
      ticketId,
      stage,
      changed: plan.changed,
      addedLabels: plan.addedLabels,
      removedLabels: plan.removedLabels,
    });
  };

  const postHandover = (ticketId: TicketId, body: string): Promise<HandoverPostResult> => {
    const current = mustFind(ticketId);
    clockTick += 1;
    const createdAt = new Date(FIRST_COMMENT_AT + clockTick * 1_000).toISOString().replace(".000Z", "Z");
    const commentId = `sim-comment-${String(clockTick)}`;
    const existing = comments.get(ticketId) ?? [];
    comments.set(ticketId, [
      ...existing,
      {
        id: commentId,
        author: SIMULATED_BOT_AUTHOR,
        authorIsBot: true,
        association: "NONE",
        body,
        createdAt,
      },
    ]);
    writeLog.push(`comment ${current.displayId}`);
    return Promise.resolve({ ticketId, commentId });
  };

  const linkPullRequest = (ticketId: TicketId, pull: PullRequestLinkInput): Promise<PullRequestLinkResult> => {
    const current = mustFind(ticketId);
    const url = pull.url.trim();
    const list = links.get(ticketId) ?? [];
    const existing = list.find((item) => item.url === url);
    if (existing !== undefined) {
      if (pull.title !== undefined) existing.title = pull.title;
      writeLog.push(`link ${current.displayId} ${url}`);
      return Promise.resolve({ ticketId, linked: true, attachmentId: existing.id, url });
    }
    linkSeq += 1;
    const attachmentId = `sim-attachment-${String(linkSeq)}`;
    list.push({ id: attachmentId, url, ...(pull.title === undefined ? {} : { title: pull.title }) });
    links.set(ticketId, list);
    writeLog.push(`link ${current.displayId} ${url}`);
    return Promise.resolve({ ticketId, linked: true, attachmentId, url });
  };

  const markDone = (ticketId: TicketId): Promise<MarkDoneResult> => {
    mustFind(ticketId);
    return Promise.resolve({ ticketId, changed: false, addedLabels: [], removedLabels: [] });
  };

  const rawWriter: IssueTrackerWriter = { setStage, postHandover, linkPullRequest, markDone };
  const writer = brandSimulatedWriter(rawWriter);

  const readQueueSnapshot = async (readOptions: ReadQueueSnapshotOptions = {}): Promise<QueueSnapshot> => {
    const effectivePolicy = readOptions.policy ?? policy;
    const explicitId = readOptions.explicitTicketId ?? null;
    const explicit =
      explicitId === null
        ? null
        : {
            id: explicitId,
            displayId: tickets.get(explicitId)?.displayId ?? (/^[0-9]+$/.test(explicitId) ? `#${explicitId}` : explicitId),
            status: tickets.has(explicitId) ? ("found" as const) : ("not-found" as const),
          };
    return {
      trackerType: "github-issues",
      scope: options.scope,
      tickets: [...tickets.values()],
      explicit,
      defaultBranch: loaded(await options.defaultBranch()),
      pulls: loaded(pulls),
      stacks: loaded(stacks),
      policy: effectivePolicy,
    };
  };

  const readComments = (ticketId: TicketId): Promise<readonly TicketComment[]> =>
    Promise.resolve(comments.get(ticketId) ?? []);

  const readParentSpec = (parentId: TicketId): Promise<ParentSpec | null> => {
    const parent = tickets.get(parentId);
    if (parent === undefined) return Promise.resolve(null);
    return Promise.resolve({
      id: parent.id,
      displayId: parent.displayId,
      title: parent.title,
      body: parent.body,
    });
  };

  return {
    trackerType: "github-issues",
    writer,
    readQueueSnapshot,
    readComments,
    readParentSpec,
    setStage,
    postHandover,
    linkPullRequest,
    markDone,
    ticket: (id) => tickets.get(id),
    labels: (id) => tickets.get(id)?.labels ?? [],
    posted: (id) => (comments.get(id) ?? []).filter((c) => c.author === SIMULATED_BOT_AUTHOR).map((c) => c.body),
    linkedPulls: (id) => [...(links.get(id) ?? [])],
    writeLog,
    update: (id, change) => {
      tickets.set(id, change(mustFind(id)));
    },
    setPulls: (nextPulls, nextStacks = stacks) => {
      pulls = [...nextPulls];
      stacks = [...nextStacks];
    },
  };
};
