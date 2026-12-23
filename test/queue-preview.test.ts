import { describe, expect, it } from "vitest";
import type { DependencyList, TicketDependencyRef } from "../src/core/dependency-graph.ts";
import {
  DEFAULT_QUEUE_POLICY,
  resolveLabelVocabulary,
  type QueuePolicy,
  type QueueSnapshot,
  type TrackedTicket,
} from "../src/core/issue-tracker.ts";
import {
  branchForTicket,
  loaded,
  missing,
  type CheckRun,
  type NativeStack,
  type PullRequestRecord,
  type PullReview,
} from "../src/core/pull-evidence.ts";
import { formatQueuePreviewJson, previewQueue, renderQueuePreviewMarkdown } from "../src/core/queue-preview.ts";

const REPO = "example-org/example-repo";
const MAIN_SHA = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
const APP = "review-app";

const POLICY: QueuePolicy = {
  ...DEFAULT_QUEUE_POLICY,
  ticketFilter: "child-only",
  stackMode: "github-native",
  approval: { checkName: "factory/independent-review", appSlug: APP, required: true },
};

const deps = (...items: TicketDependencyRef[]): DependencyList => ({ status: "loaded", items });
const openRef = (id: string, externalScope: string | null = null): TicketDependencyRef => ({
  id,
  displayId: `#${id}`,
  externalScope,
  state: "open",
});
const closedRef = (id: string): TicketDependencyRef => ({
  id,
  displayId: `#${id}`,
  externalScope: null,
  state: "closed",
});

const QUEUED = ["ready-for-agent", "factory:run"] as const;
const AWAITING = [...QUEUED, "factory:awaiting-human"] as const;

const ticket = (id: string, overrides: Partial<TrackedTicket> = {}): TrackedTicket => ({
  id,
  displayId: `#${id}`,
  title: `Ticket ${id}`,
  state: "open",
  labels: [...QUEUED],
  parentId: "1",
  subIssueCount: 0,
  body: "",
  blockedBy: deps(),
  blocking: deps(),
  ...overrides,
});

const linked = (tickets: readonly TrackedTicket[]): TrackedTicket[] =>
  tickets.map((target) => ({
    ...target,
    blocking: deps(
      ...tickets
        .filter(
          (other) =>
            other.blockedBy.status === "loaded" &&
            other.blockedBy.items.some((b) => b.externalScope === null && b.id === target.id),
        )
        .map((other) => ({ id: other.id, displayId: other.displayId, externalScope: null, state: other.state })),
    ),
  }));

const sha = (pullNumber: number, version = 1): string =>
  `${String(pullNumber).padStart(4, "0")}${String(version).padStart(4, "0")}`.padEnd(40, "f");

const pull = (number: number, ticketId: string, overrides: Partial<PullRequestRecord> = {}): PullRequestRecord => {
  const base: PullRequestRecord = {
    number,
    state: "open",
    merged: false,
    draft: false,
    headRef: branchForTicket(ticketId),
    headSha: sha(number),
    headRepo: REPO,
    baseRef: "main",
    baseSha: MAIN_SHA,
    createdAt: `2026-12-01T00:00:${String(number % 60).padStart(2, "0")}Z`,
    author: "runner[bot]",
    stack: null,
    checkRuns: loaded([]),
    statuses: loaded({ state: "pending", total: 0 }),
    reviews: loaded([]),
  };
  const merged = { ...base, ...overrides };
  const defaultChecks: CheckRun[] = [
    {
      id: number * 10,
      name: "CI",
      appSlug: "github-actions",
      externalId: null,
      headSha: merged.headSha,
      status: "completed",
      conclusion: "success",
    },
    {
      id: number * 100,
      name: POLICY.approval.checkName,
      appSlug: APP,
      externalId: `pr-${number}:${merged.baseSha}`,
      headSha: merged.headSha,
      status: "completed",
      conclusion: "success",
    },
  ];
  return {
    ...merged,
    checkRuns: overrides.checkRuns ?? loaded(defaultChecks),
  };
};

const snapshot = (
  tickets: readonly TrackedTicket[],
  extra: Partial<Omit<QueueSnapshot, "tickets">> = {},
): QueueSnapshot => ({
  trackerType: "github-issues",
  scope: REPO,
  tickets,
  explicit: null,
  defaultBranch: loaded({ name: "main", sha: MAIN_SHA }),
  pulls: loaded([]),
  stacks: loaded([]),
  policy: POLICY,
  ...extra,
});

describe("previewQueue eligibility ladder and ticket filters", () => {
  it("evaluates every skip code cleanly and selects the lowest-ID eligible ticket", () => {
    const tickets = linked([
      ticket("1", { state: "closed" }),
      ticket("2", { subIssueCount: 2 }),
      ticket("3", { parentId: null }),
      ticket("4", { labels: ["ready-for-human", "factory:run"] }),
      ticket("5", { labels: ["needs-triage", "ready-for-agent", "factory:run"] }),
      ticket("6", { labels: ["factory:run"] }),
      ticket("7", { labels: ["ready-for-agent", "factory:run", "factory:awaiting-human", "factory:blocked"] }),
      ticket("8", { labels: ["ready-for-agent"] }),
      ticket("9", { labels: ["ready-for-agent", "factory:run", "factory:blocked"] }),
      ticket("10"),
      ticket("11"),
    ]);

    const preview = previewQueue(snapshot(tickets));
    const verdictById = new Map(preview.order.map((entry) => [entry.id, entry.verdict]));

    expect(verdictById.get("1")).toMatchObject({ kind: "skip", code: "complete" });
    expect(verdictById.get("2")).toMatchObject({ kind: "skip", code: "parent" });
    expect(verdictById.get("3")).toMatchObject({ kind: "skip", code: "not-a-child" });
    expect(verdictById.get("4")).toMatchObject({ kind: "skip", code: "human-only" });
    expect(verdictById.get("5")).toMatchObject({ kind: "skip", code: "not-ready" });
    expect(verdictById.get("6")).toMatchObject({ kind: "skip", code: "not-ready" });
    expect(verdictById.get("7")).toMatchObject({ kind: "skip", code: "conflicting-labels" });
    expect(verdictById.get("9")).toMatchObject({ kind: "skip", code: "factory-blocked" });
    expect(verdictById.get("10")).toEqual({
      kind: "eligible",
      action: { kind: "start", base: { branch: "main", sha: MAIN_SHA, stack: null } },
    });
    expect(preview.next?.id).toBe("10");
    expect(preview.notQueuedCount).toBe(1);

    const explicitUnqueued = previewQueue(snapshot(tickets, { explicit: { id: "8", displayId: "#8", status: "found" } }));
    expect(explicitUnqueued.explicit?.verdict).toMatchObject({ kind: "skip", code: "not-queued" });
    expect(explicitUnqueued.next).toBeNull();
  });

  it("allows parentless leaf tickets when ticketFilter is leaf, while still skipping parent specs", () => {
    const tickets = linked([
      ticket("1", { parentId: null, subIssueCount: 1 }),
      ticket("2", { parentId: null, subIssueCount: 0 }),
    ]);

    const preview = previewQueue(
      snapshot(tickets, {
        policy: { ...POLICY, ticketFilter: "leaf" },
      }),
    );
    expect(preview.order.find((e) => e.id === "1")?.verdict).toMatchObject({ kind: "skip", code: "parent" });
    expect(preview.next?.id).toBe("2");
    expect(preview.next?.action).toEqual({
      kind: "start",
      base: { branch: "main", sha: MAIN_SHA, stack: null },
    });
  });

  it("supports custom label vocabularies configured via labelPrefix and labels overrides", () => {
    const labels = resolveLabelVocabulary({
      labelPrefix: "bot",
      labels: { readyForAgent: "agent-ok", readyForHuman: "manual-only" },
    });
    const tickets = linked([
      ticket("10", { labels: ["agent-ok", "bot:run"] }),
      ticket("11", { labels: ["manual-only", "bot:run"] }),
    ]);

    const preview = previewQueue(
      snapshot(tickets, {
        policy: { ...POLICY, labels },
      }),
    );
    expect(preview.next?.id).toBe("10");
    expect(preview.order.find((e) => e.id === "11")?.verdict).toMatchObject({ kind: "skip", code: "human-only" });
  });
});

describe("previewQueue when the tracker scope is not the repository", () => {
  const teamScoped = (pulls: readonly PullRequestRecord[]): QueueSnapshot =>
    snapshot(
      linked([
        ticket("ENG-40", { displayId: "ENG-40", labels: AWAITING }),
        ticket("ENG-41", { displayId: "ENG-41", blockedBy: deps({ ...openRef("ENG-40"), displayId: "ENG-40" }) }),
      ]),
      { trackerType: "linear", scope: "ENG", repository: "Example-Org/Example-Repo", pulls: loaded(pulls), policy: { ...POLICY, stackMode: "branch" } },
    );

  it("stacks on a runner PR from the repository, whatever the letter case of its name", () => {
    const preview = previewQueue(teamScoped([pull(80, "ENG-40")]));

    expect(preview.next?.action).toEqual({ kind: "start", base: { branch: "factory/issue-ENG-40", sha: sha(80), stack: "PR #80" } });
    expect(preview.reconciliation).toEqual([]);
  });

  it.each([
    ["a fork", "somebody/example-repo", "from another repository"],
    ["a deleted fork", null, "from an unknown repository"],
  ])("ignores a PR from %s that uses a runner branch name", (_, headRepo, note) => {
    const preview = previewQueue(teamScoped([pull(80, "ENG-40", { headRepo })]));

    expect(preview.next).toBeNull();
    expect(preview.stacks).toEqual([]);
    expect(preview.reconciliation.join("\n")).toContain(note);
  });
});

describe("previewQueue dependencies, cycles, constraints, and stacking", () => {
  it("skips dependency cycles and direction mismatches with exact skip codes", () => {
    const cyc1 = ticket("1", { blockedBy: deps(openRef("2")), blocking: deps(openRef("2")) });
    const cyc2 = ticket("2", { blockedBy: deps(openRef("1")), blocking: deps(openRef("1")) });
    const mismatchA = ticket("3", { blockedBy: deps(openRef("4")), blocking: deps() });
    const mismatchB = ticket("4", { blockedBy: deps(), blocking: deps() });
    const ok = ticket("5");

    const preview = previewQueue(snapshot([cyc1, cyc2, mismatchA, mismatchB, ok]));
    expect(preview.cycles).toEqual([["1", "2"]]);
    expect(preview.order.find((e) => e.id === "1")?.verdict).toMatchObject({ kind: "skip", code: "cycle" });
    expect(preview.order.find((e) => e.id === "3")?.verdict).toMatchObject({
      kind: "skip",
      code: "dependencies-unknown",
    });
    expect(preview.next?.id).toBe("4");
  });

  it("resolves stacked base branch in branch stackMode without requiring native GitHub stacks", () => {
    const pr1 = pull(101, "1");
    const tickets = linked([
      ticket("1", { labels: [...AWAITING] }),
      ticket("2", { blockedBy: deps(openRef("1")) }),
      ticket("3"),
    ]);

    const preview = previewQueue(
      snapshot(tickets, {
        pulls: loaded([pr1]),
        stacks: missing("HTTP 404"),
        policy: { ...POLICY, stackMode: "branch" },
      }),
    );

    expect(preview.evidenceGaps).toEqual([]);
    // Extending existing stack (#2 on PR #101) beats starting a new stack (#3 on main).
    expect(preview.next?.id).toBe("2");
    expect(preview.next?.action).toEqual({
      kind: "start",
      base: { branch: "factory/issue-1", sha: pr1.headSha, stack: "PR #101" },
    });
  });

  it("blocks stacking onto open PRs when stackMode is none", () => {
    const pr1 = pull(101, "1");
    const tickets = linked([
      ticket("1", { labels: [...AWAITING] }),
      ticket("2", { blockedBy: deps(openRef("1")) }),
    ]);

    const preview = previewQueue(
      snapshot(tickets, {
        pulls: loaded([pr1]),
        stacks: missing("HTTP 404"),
        policy: { ...POLICY, stackMode: "none" },
      }),
    );

    expect(preview.next).toBeNull();
    expect(preview.order.find((e) => e.id === "2")?.verdict).toMatchObject({ kind: "skip", code: "waiting" });
  });

  it("enforces Requires merge Factory constraints until the blocker merges to default branch", () => {
    const pr1 = pull(101, "1");
    const t1 = ticket("1", { labels: [...AWAITING] });
    const t2 = ticket("2", {
      blockedBy: deps(openRef("1")),
      body: "## Factory constraints\n- Requires merge: #1",
    });

    const waitingPreview = previewQueue(
      snapshot(linked([t1, t2]), { pulls: loaded([pr1]), policy: { ...POLICY, stackMode: "branch" } }),
    );
    expect(waitingPreview.order.find((e) => e.id === "2")?.verdict).toMatchObject({
      kind: "skip",
      code: "waiting",
    });

    // Once closed and merged to main, #2 is eligible against main.
    const mergedPr1 = pull(101, "1", { state: "closed", merged: true });
    const closedT1 = ticket("1", { state: "closed", labels: [] });
    const unblockedT2 = ticket("2", {
      blockedBy: deps(closedRef("1")),
      body: "## Factory constraints\n- Requires merge: #1",
    });
    const readyPreview = previewQueue(
      snapshot(linked([closedT1, unblockedT2]), { pulls: loaded([mergedPr1]), policy: { ...POLICY, stackMode: "branch" } }),
    );
    expect(readyPreview.next?.id).toBe("2");
    expect(readyPreview.next?.action).toEqual({
      kind: "start",
      base: { branch: "main", sha: MAIN_SHA, stack: null },
    });
  });

  it("ranks change requests above repairs, stack extensions, and new stacks, and blocks when active", () => {
    const pr1 = pull(101, "1", {
      reviews: loaded<PullReview[]>([
        {
          id: 5,
          state: "CHANGES_REQUESTED",
          commitId: sha(101),
          author: "maintainer",
          authorIsBot: false,
          association: "MEMBER",
        },
      ]),
    });
    const pr2 = pull(102, "2");
    const stack2: NativeStack = {
      number: 9,
      baseRef: "main",
      createdAt: "2026-12-01T00:00:00Z",
      pulls: [{ number: 102, state: "open", merged: false, headRef: pr2.headRef, headSha: pr2.headSha }],
    };

    const tickets = linked([
      ticket("1", { labels: [...AWAITING] }),
      ticket("2", { labels: [...AWAITING] }),
      ticket("3", { blockedBy: deps(openRef("2")) }),
      ticket("4"),
    ]);

    const preview = previewQueue(
      snapshot(tickets, {
        pulls: loaded([pr1, { ...pr2, stack: { number: 9, position: 1, size: 1 } }]),
        stacks: loaded([stack2]),
      }),
    );

    expect(preview.next?.id).toBe("1");
    expect(preview.next?.action).toMatchObject({ kind: "repair", repair: "change-request", pull: 101 });

    // If another ticket is actively implementing, nothing else can start.
    const busyPreview = previewQueue(
      snapshot([...tickets, ticket("5", { labels: [...QUEUED, "factory:implementing"] })], {
        pulls: loaded([pr1, { ...pr2, stack: { number: 9, position: 1, size: 1 } }]),
        stacks: loaded([stack2]),
      }),
    );
    expect(busyPreview.next).toBeNull();
    expect(busyPreview.nextReason).toContain("#5");
  });

  it("renders readable markdown and valid JSON without mutating inputs", () => {
    const preview = previewQueue(snapshot(linked([ticket("10", { title: "Ship feature | v1" })])));
    const md = renderQueuePreviewMarkdown(preview);
    expect(md).toContain("read-only");
    expect(md).toContain("#10");
    expect(md).toContain("Ship feature \\| v1");
    expect(md).toContain("main");

    const parsed = JSON.parse(formatQueuePreviewJson(preview)) as { next: { id: string; action: { base: { branch: string } } } };
    expect(parsed.next.id).toBe("10");
    expect(parsed.next.action.base.branch).toBe("main");
  });

  it("handles duplicate conflicting copies, existing open/merged PRs, and broken stack repair ordering", () => {
    const dupA = ticket("1", { title: "First title" });
    const dupB = ticket("1", { title: "Changed title mid-read" });
    const hasOpenPr = ticket("2");
    const hasMergedPr = ticket("3");
    const openPr2 = pull(201, "2");
    const mergedPr3 = pull(202, "3", { state: "closed", merged: true });

    const preview = previewQueue(
      snapshot([dupA, dupB, hasOpenPr, hasMergedPr], {
        pulls: loaded([openPr2, mergedPr3]),
        policy: { ...POLICY, stackMode: "branch" },
      }),
    );

    expect(preview.order.find((e) => e.id === "1")?.verdict).toMatchObject({ kind: "skip", code: "conflicting-snapshot" });
    expect(preview.order.find((e) => e.id === "2")?.verdict).toMatchObject({ kind: "skip", code: "has-pull-request" });
    expect(preview.order.find((e) => e.id === "3")?.verdict).toMatchObject({ kind: "skip", code: "has-pull-request" });
    expect(preview.reconciliation.length).toBeGreaterThanOrEqual(2);

    // Broken stack: bottom PR gets repair (broken-stack), upper PR pauses until bottom is restacked.
    const bottom = pull(210, "10", { baseRef: "wrong-base" });
    const top = pull(211, "11", { baseRef: bottom.headRef, baseSha: bottom.headSha });
    const brokenPreview = previewQueue(
      snapshot(
        linked([
          ticket("10", { labels: [...AWAITING] }),
          ticket("11", { labels: [...AWAITING], blockedBy: deps(openRef("10")) }),
        ]),
        { pulls: loaded([bottom, top]), policy: { ...POLICY, stackMode: "branch" } },
      ),
    );
    expect(brokenPreview.next?.id).toBe("10");
    expect(brokenPreview.next?.action).toMatchObject({ kind: "repair", repair: "broken-stack", pull: 210 });
    expect(brokenPreview.order.find((e) => e.id === "11")?.verdict).toMatchObject({ kind: "skip", code: "paused" });
  });
});
