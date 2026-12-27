import { describe, expect, it } from "vitest";
import {
  DEFAULT_QUEUE_POLICY,
  resolveDoneLabel,
  resolveLabelVocabulary,
  type QueuePolicy,
  type QueueSnapshot,
  type TrackedTicket,
} from "../src/core/issue-tracker.ts";
import {
  findReconcilableLinearTickets,
  formatLinearAttachmentTitle,
  inferTeamKeyFromTicketId,
  MAX_LINEAR_ATTACHMENT_TITLE_CHARS,
  MAX_PARENT_DESCRIPTION_CHARS,
  normalizeLinearTeamKey,
  planLinearMarkDoneTransition,
  planLinearStageLabelTransition,
  reconcileMergedLinearTickets,
  resolveLinearTicketState,
  resolveSingleLinearTeam,
  truncateParentDescription,
} from "../src/core/linear-tracker.ts";
import {
  appendMarkdownHandoverComment,
  parseMarkdownTicket,
  updateMarkdownTicketLabels,
} from "../src/core/local-markdown.ts";
import { loaded, missing, type PullRequestRecord } from "../src/core/pull-evidence.ts";
import { previewQueue } from "../src/core/queue-preview.ts";

const MAIN_SHA = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";

describe("pure Linear tracker domain helpers", () => {
  it("normalises labelPrefix trailing colons and resolves done labels", () => {
    const vocab = resolveLabelVocabulary({ labelPrefix: "sandcastle:" });
    expect(vocab.run).toBe("sandcastle:run");
    expect(vocab.awaitingHuman).toBe("sandcastle:awaiting-human");
    expect(resolveDoneLabel({ labelPrefix: "sandcastle:" })).toBe("sandcastle:done");
    expect(resolveDoneLabel({ labelPrefix: "sandcastle", labels: { done: "custom:done" } })).toBe("custom:done");
    expect(resolveDoneLabel()).toBe("factory:done");
  });

  it("gives done label precedence over stuck active labels and maps completed/canceled states to closed", () => {
    expect(resolveLinearTicketState("started", ["factory:implementing", "factory:done"], "factory:done")).toBe("closed");
    expect(resolveLinearTicketState("completed", ["factory:run"], "factory:done")).toBe("closed");
    expect(resolveLinearTicketState("canceled", ["factory:run"], "factory:done")).toBe("closed");
    expect(resolveLinearTicketState("started", ["factory:run", "factory:implementing"], "factory:done")).toBe("open");
    expect(resolveLinearTicketState(null, ["factory:run"], "factory:done")).toBe("open");
  });

  it("refuses to silently mutate a ticket marked done unless allowMutateDone is explicitly true, while preserving checkpoint and non-stage labels", () => {
    const vocab = resolveLabelVocabulary({
      labelPrefix: "sandcastle",
      labels: {
        implementing: "sandcastle:in-progress",
        blocked: "sandcastle:needs-human",
        awaitingHuman: "sandcastle:awaiting-human-test",
      },
    });

    expect(() =>
      planLinearStageLabelTransition(
        ["ready-for-agent", "sandcastle:run", "sandcastle:done", "sandcastle:checkpoint"],
        "implementing",
        vocab,
        { doneLabel: "sandcastle:done" },
      ),
    ).toThrow(/done/i);

    const allowed = planLinearStageLabelTransition(
      ["ready-for-agent", "sandcastle:run", "sandcastle:in-progress", "sandcastle:checkpoint", "backend"],
      "awaiting-human",
      vocab,
      { doneLabel: "sandcastle:done" },
    );
    expect(allowed.changed).toBe(true);
    expect(allowed.removedLabels).toEqual(["sandcastle:in-progress"]);
    expect(allowed.addedLabels).toEqual(["sandcastle:awaiting-human-test"]);
    expect(allowed.nextLabels).toEqual([
      "ready-for-agent",
      "sandcastle:run",
      "sandcastle:checkpoint",
      "backend",
      "sandcastle:awaiting-human-test",
    ]);
  });

  it("truncates long parent descriptions at MAX_PARENT_DESCRIPTION_CHARS and leaves shorter ones untouched", () => {
    const exact = "a".repeat(MAX_PARENT_DESCRIPTION_CHARS);
    expect(truncateParentDescription(exact)).toBe(exact);

    const oversized = "b".repeat(MAX_PARENT_DESCRIPTION_CHARS + 50);
    const truncated = truncateParentDescription(oversized);
    expect(truncated.startsWith("b".repeat(MAX_PARENT_DESCRIPTION_CHARS))).toBe(true);
    expect(truncated).toContain(`[Parent description truncated at ${MAX_PARENT_DESCRIPTION_CHARS} characters.]`);
  });

  it("validates team keys and infers team key prefixes from identifiers without hardcoded defaults", () => {
    expect(normalizeLinearTeamKey("  ENG  ")).toBe("ENG");
    expect(() => normalizeLinearTeamKey("bad team!")).toThrow();
    expect(inferTeamKeyFromTicketId("ENG-42")).toBe("ENG");
    expect(inferTeamKeyFromTicketId("CORE_2-7")).toBe("CORE_2");
    expect(inferTeamKeyFromTicketId("42")).toBeNull();
  });

  it("formats Linear pull request attachment titles from explicit title or PR URL fallback", () => {
    expect(
      formatLinearAttachmentTitle({
        url: "https://github.com/example-org/example-repo/pull/41",
        title: "  Add attachment support  ",
      }),
    ).toBe("Add attachment support");
    expect(
      formatLinearAttachmentTitle({
        url: "https://github.com/example-org/example-repo/pull/41",
      }),
    ).toBe("Pull Request #41");
    expect(
      formatLinearAttachmentTitle({
        url: "https://github.com/example-org/example-repo/pull/41",
        title: "   ",
      }),
    ).toBe("Pull Request #41");
    expect(formatLinearAttachmentTitle({ url: "https://example.com/changes/abc" })).toBe("Pull Request");
    expect(
      formatLinearAttachmentTitle({
        url: "https://github.com/example-org/example-repo/pull/41",
        title: "a".repeat(MAX_LINEAR_ATTACHMENT_TITLE_CHARS + 25),
      }).length,
    ).toBe(MAX_LINEAR_ATTACHMENT_TITLE_CHARS);
  });

  it("resolves a single Linear team and fails closed on zero or multiple teams", () => {
    expect(resolveSingleLinearTeam([{ id: " team-1 ", key: " OPS " }])).toEqual({
      id: "team-1",
      key: "OPS",
    });

    expect(
      resolveSingleLinearTeam([
        { id: "team-1", key: "OPS" },
        { id: "team-1", key: "OPS" },
      ]),
    ).toEqual({ id: "team-1", key: "OPS" });

    expect(() => resolveSingleLinearTeam([])).toThrow(/no linear teams/i);
    expect(() =>
      resolveSingleLinearTeam([
        { id: "team-2", key: "OPS" },
        { id: "team-1", key: "ENG" },
      ]),
    ).toThrow(/ENG, OPS[\s\S]*tracker\.teamKey/);
    expect(() => resolveSingleLinearTeam([{ id: "   ", key: "OPS" }])).toThrow(/empty/i);
  });

  it("plans atomic markDone transitions removing awaiting-human and run while preserving unrelated labels and staying idempotent", () => {
    const vocab = resolveLabelVocabulary({
      labelPrefix: "sandcastle",
      labels: { awaitingHuman: "sandcastle:awaiting-human-test" },
    });

    const plan = planLinearMarkDoneTransition(
      ["ready-for-agent", "sandcastle:run", "sandcastle:awaiting-human-test", "backend", "priority:high"],
      vocab,
      "sandcastle:done",
    );
    expect(plan).toEqual({
      changed: true,
      addedLabels: ["sandcastle:done"],
      removedLabels: ["sandcastle:run", "sandcastle:awaiting-human-test"],
      nextLabels: ["ready-for-agent", "backend", "priority:high", "sandcastle:done"],
    });

    // Already-done ticket is an idempotent no-op (never mutated).
    const repeat = planLinearMarkDoneTransition(plan.nextLabels, vocab, "sandcastle:done");
    expect(repeat).toEqual({
      changed: false,
      addedLabels: [],
      removedLabels: [],
      nextLabels: ["ready-for-agent", "backend", "priority:high", "sandcastle:done"],
    });

    // Ticket manually carrying done alongside leftover labels is also untouched (fail-closed done protection).
    const manualDone = planLinearMarkDoneTransition(
      ["ready-for-agent", "sandcastle:run", "sandcastle:awaiting-human-test", "sandcastle:done"],
      vocab,
      "sandcastle:done",
    );
    expect(manualDone.changed).toBe(false);
    expect(manualDone.addedLabels).toEqual([]);
    expect(manualDone.removedLabels).toEqual([]);

    // Works when awaiting-human is present without run label.
    const withoutRun = planLinearMarkDoneTransition(
      ["ready-for-agent", "sandcastle:awaiting-human-test", "frontend"],
      vocab,
      "sandcastle:done",
    );
    expect(withoutRun).toEqual({
      changed: true,
      addedLabels: ["sandcastle:done"],
      removedLabels: ["sandcastle:awaiting-human-test"],
      nextLabels: ["ready-for-agent", "frontend", "sandcastle:done"],
    });

    // Refuses (no-op) tickets that are blocked, active, conflicting, or lack awaiting-human.
    for (const ineligible of [
      ["ready-for-agent", "sandcastle:run", "sandcastle:blocked"],
      ["ready-for-agent", "sandcastle:run", "sandcastle:implementing"],
      ["ready-for-agent", "sandcastle:run", "sandcastle:awaiting-human-test", "sandcastle:blocked"],
      ["ready-for-agent", "sandcastle:run"],
    ]) {
      const skipped = planLinearMarkDoneTransition(ineligible, vocab, "sandcastle:done");
      expect(skipped).toEqual({ changed: false, addedLabels: [], removedLabels: [], nextLabels: ineligible });
    }
  });

  it("selects only eligible awaiting-human Linear tickets with a merged main-branch Runner PR and zero open Runner PRs", async () => {
    const repo = "example-org/example-repo";
    const makeTicket = (id: string, overrides: Partial<TrackedTicket> = {}): TrackedTicket => ({
      id,
      displayId: id,
      title: `Ticket ${id}`,
      state: "open",
      labels: ["ready-for-agent", "factory:run", "factory:awaiting-human", "backend"],
      parentId: null,
      subIssueCount: 0,
      body: "",
      blockedBy: { status: "loaded", items: [] },
      blocking: { status: "loaded", items: [] },
      ...overrides,
    });
    const makePull = (
      number: number,
      headRef: string,
      overrides: Partial<PullRequestRecord> = {},
    ): PullRequestRecord => ({
      number,
      state: "closed",
      merged: true,
      draft: false,
      headRef,
      headSha: String(number % 10).repeat(40),
      headRepo: repo,
      baseRef: "main",
      baseSha: MAIN_SHA,
      createdAt: "2026-12-01T00:00:00Z",
      author: "sandcastle[bot]",
      stack: null,
      checkRuns: null,
      statuses: null,
      reviews: null,
      ...overrides,
    });

    const snapshot: QueueSnapshot = {
      trackerType: "linear",
      scope: "ENG",
      repository: repo,
      defaultBranch: loaded({ name: "main", sha: MAIN_SHA }),
      stacks: loaded([]),
      explicit: null,
      policy: DEFAULT_QUEUE_POLICY,
      tickets: [
        makeTicket("ENG-1"), // Eligible: open, awaiting-human, 0 open PRs, merged PR into main
        makeTicket("ENG-2"), // Excluded: merged only into non-main stacked branch
        makeTicket("ENG-3"), // Excluded: closed unmerged PR
        makeTicket("ENG-4", { labels: ["ready-for-agent", "factory:run", "factory:blocked"] }), // Excluded: Blocked
        makeTicket("ENG-5", { labels: ["ready-for-agent", "factory:run", "factory:implementing"] }), // Excluded: active
        makeTicket("ENG-6", { labels: ["ready-for-agent", "factory:run", "factory:awaiting-human", "factory:blocked"] }), // Excluded: conflicting stage labels
        makeTicket("ENG-7", { labels: ["ready-for-agent", "factory:run"] }), // Excluded: unlabelled (no stage label)
        makeTicket("ENG-8", { state: "closed", labels: ["ready-for-agent", "factory:done"] }), // Excluded: already done/closed
        makeTicket("ENG-9"), // Excluded: has an open Runner PR alongside a merged PR
        makeTicket("ENG-10"), // Excluded: merged PR came from a fork
        makeTicket("ENG-11"), // Excluded: merged PR is a Human PR (non-runner branch)
        makeTicket("ENG-12", { labels: ["ready-for-agent", "factory:awaiting-human"] }), // Eligible: awaiting-human without run label
        makeTicket("ENG-13"), // Excluded: conflicting duplicate ticket entries in snapshot
        makeTicket("ENG-13", { title: "Different title" }),
        makeTicket("ENG-14", { state: "closed", nativeStateType: "completed" }), // Eligible: Linear completed it on merge, labels are stale
        makeTicket("ENG-15", { state: "closed", nativeStateType: "canceled" }), // Excluded: canceled
        makeTicket("ENG-16", { state: "closed", nativeStateType: "completed", labels: ["factory:awaiting-human", "factory:done"] }), // Excluded: already done
        makeTicket("ENG-17", { state: "closed", nativeStateType: "completed" }), // Excluded: still has an open Runner PR
        makeTicket("ENG-18", { state: "closed", nativeStateType: "completed" }), // Excluded: completed by hand, no merged Runner PR
        makeTicket("ENG-19", { state: "closed", nativeStateType: "completed", labels: ["ready-for-agent", "factory:run"] }), // Excluded: completed, but never awaiting-human
        makeTicket("ENG-20", { state: "closed" }), // Excluded: closed for an unknown reason
        makeTicket("ENG-21", { state: "closed", nativeStateType: "completed" }), // Excluded: merged only into a non-main branch
      ],
      pulls: loaded([
        makePull(41, "factory/issue-ENG-1"),
        makePull(42, "factory/issue-ENG-2", { baseRef: "factory/issue-ENG-1" }),
        makePull(43, "factory/issue-ENG-3", { state: "closed", merged: false }),
        makePull(44, "factory/issue-ENG-4"),
        makePull(45, "factory/issue-ENG-5"),
        makePull(46, "factory/issue-ENG-6"),
        makePull(47, "factory/issue-ENG-7"),
        makePull(48, "factory/issue-ENG-8"),
        makePull(49, "factory/issue-ENG-9"),
        makePull(50, "factory/issue-ENG-9", { state: "open", merged: false }),
        makePull(51, "factory/issue-ENG-10", { headRepo: "fork-owner/example-repo" }),
        makePull(52, "feat/manual-eng-11"),
        makePull(53, "factory/issue-ENG-12"),
        makePull(54, "factory/issue-ENG-13"),
        makePull(55, "factory/issue-ENG-14"),
        makePull(56, "factory/issue-ENG-15"),
        makePull(57, "factory/issue-ENG-16"),
        makePull(58, "factory/issue-ENG-17"),
        makePull(59, "factory/issue-ENG-17", { state: "open", merged: false }),
        makePull(60, "factory/issue-ENG-19"),
        makePull(61, "factory/issue-ENG-20"),
        makePull(62, "factory/issue-ENG-21", { baseRef: "factory/issue-ENG-1" }),
      ]),
    };

    expect(findReconcilableLinearTickets(snapshot)).toEqual([
      { ticketId: "ENG-1", displayId: "ENG-1", mergedPullNumbers: [41] },
      { ticketId: "ENG-12", displayId: "ENG-12", mergedPullNumbers: [53] },
      { ticketId: "ENG-14", displayId: "ENG-14", mergedPullNumbers: [55] },
    ]);

    // Never reconciles non-Linear snapshots or snapshots with missing Main Branch / pulls evidence.
    expect(findReconcilableLinearTickets({ ...snapshot, trackerType: "github-issues" })).toEqual([]);
    expect(findReconcilableLinearTickets({ ...snapshot, defaultBranch: missing("no Main Branch") })).toEqual([]);
    expect(findReconcilableLinearTickets({ ...snapshot, pulls: missing("no pulls") })).toEqual([]);

    // Reconcile helper calls markDone for each eligible ticket in deterministic order.
    const marked: string[] = [];
    const reconciled = await reconcileMergedLinearTickets({
      snapshot,
      doneLabel: "factory:done",
      target: {
        markDone: (ticketId) => {
          marked.push(ticketId);
          return Promise.resolve({
            ticketId,
            changed: true,
            addedLabels: ["factory:done"],
            removedLabels: ["factory:awaiting-human", "factory:run"],
          });
        },
      },
    });
    expect(marked).toEqual(["ENG-1", "ENG-12", "ENG-14"]);
    expect(reconciled.map((entry) => entry.ticketId)).toEqual(["ENG-1", "ENG-12", "ENG-14"]);
  });
});

describe("pure local-markdown ticket parser and serializer", () => {
  it("parses frontmatter, body, and structured or heading comments cleanly", () => {
    const raw = [
      "---",
      "id: TASK-10",
      'title: "Add caching: phase 1"',
      "state: open",
      "labels:",
      "  - ready-for-agent",
      "  - factory:run",
      "parent: TASK-1",
      "blockedBy: [TASK-9]",
      "branch: factory/issue-TASK-10",
      "---",
      "",
      "Implement local disk caching.",
      "",
      "## Comments",
      "",
      '<!-- sandcastle-comment {"id":"c1","author":"maintainer","authorIsBot":false,"association":"MEMBER","createdAt":"2026-12-01T00:00:01Z"} -->',
      "Keep writes atomic.",
      "",
    ].join("\n");

    const parsed = parseMarkdownTicket("TASK-10.md", raw);
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({
      id: "TASK-10",
      displayId: "TASK-10",
      title: "Add caching: phase 1",
      state: "open",
      labels: ["ready-for-agent", "factory:run"],
      parentId: "TASK-1",
      blockedBy: ["TASK-9"],
      branchName: "factory/issue-TASK-10",
      body: "Implement local disk caching.",
    });
    expect(parsed?.comments).toEqual([
      {
        id: "c1",
        author: "maintainer",
        authorIsBot: false,
        association: "MEMBER",
        body: "Keep writes atomic.",
        createdAt: "2026-12-01T00:00:01Z",
      },
    ]);
  });

  it("skips README.md without frontmatter and updates labels/comments without corrupting body", () => {
    expect(parseMarkdownTicket("README.md", "# Tickets\n\nJust docs.\n")).toBeNull();

    const initial = [
      "---",
      "id: 5",
      "title: Build parser",
      "labels: [ready-for-agent, factory:run]",
      "---",
      "",
      "Body text with --- separator inside.",
      "",
    ].join("\n");

    const withStage = updateMarkdownTicketLabels(initial, ["ready-for-agent", "factory:run", "factory:implementing"]);
    const reparsed = parseMarkdownTicket("5.md", withStage);
    expect(reparsed?.labels).toEqual(["ready-for-agent", "factory:run", "factory:implementing"]);
    expect(reparsed?.body).toBe("Body text with --- separator inside.");

    const withHandover = appendMarkdownHandoverComment(withStage, {
      id: "handover-1",
      author: "sandcastle-runner",
      authorIsBot: true,
      association: "OWNER",
      body: "Parked after checks failed.",
      createdAt: "2026-12-02T10:00:00Z",
    });
    const reparsedAfterComment = parseMarkdownTicket("5.md", withHandover);
    expect(reparsedAfterComment?.body).toBe("Body text with --- separator inside.");
    expect(reparsedAfterComment?.comments).toHaveLength(1);
    expect(reparsedAfterComment?.comments[0]?.body).toBe("Parked after checks failed.");
  });
});

describe("lightweight branch stacking in previewQueue", () => {
  const makeTicket = (id: string, overrides: Partial<TrackedTicket> = {}): TrackedTicket => ({
    id,
    displayId: id,
    title: `Ticket ${id}`,
    state: "open",
    labels: ["ready-for-agent", "sandcastle:run"],
    parentId: null,
    subIssueCount: 0,
    body: "",
    blockedBy: { status: "loaded", items: [] },
    blocking: { status: "loaded", items: [] },
    ...overrides,
  });

  it("unblocks dependants when blocker has awaiting-human-test in lightweight stack mode and resolves base branch", () => {
    const vocab = resolveLabelVocabulary({
      labelPrefix: "sandcastle",
      labels: { awaitingHuman: "sandcastle:awaiting-human-test" },
    });
    const policy: QueuePolicy = {
      ...DEFAULT_QUEUE_POLICY,
      ticketFilter: "leaf",
      stackMode: "branch",
      branchPrefix: "sandcastle/",
      labels: vocab,
      lightweightStack: true,
      approval: { checkName: "factory/independent-review", appSlug: null, required: false },
    };

    const t1 = makeTicket("ENG-1", {
      labels: ["ready-for-agent", "sandcastle:run", "sandcastle:awaiting-human-test"],
      branchName: "sandcastle/ENG-1",
      blocking: { status: "loaded", items: [{ id: "ENG-2", displayId: "ENG-2", externalScope: null, state: "open" }] },
    });
    const t2 = makeTicket("ENG-2", {
      blockedBy: { status: "loaded", items: [{ id: "ENG-1", displayId: "ENG-1", externalScope: null, state: "open" }] },
    });

    const snap: QueueSnapshot = {
      trackerType: "linear",
      scope: "ENG",
      tickets: [t1, t2],
      explicit: null,
      defaultBranch: loaded({ name: "main", sha: MAIN_SHA }),
      pulls: loaded([]),
      stacks: loaded([]),
      policy,
    };

    const preview = previewQueue(snap);
    expect(preview.reconciliation).toEqual([]);
    expect(preview.evidenceGaps).toEqual([]);
    expect(preview.order.find((e) => e.id === "ENG-1")?.verdict).toMatchObject({
      kind: "skip",
      code: "awaiting-human",
    });
    expect(preview.next?.id).toBe("ENG-2");
    expect(preview.next?.action).toEqual({
      kind: "start",
      base: { branch: "sandcastle/ENG-1", sha: MAIN_SHA, stack: "sandcastle/ENG-1" },
    });

    // When stackMode is "none", lightweightStack must NOT unblock dependants.
    const noStackPreview = previewQueue({ ...snap, policy: { ...policy, stackMode: "none" } });
    expect(noStackPreview.next).toBeNull();
    expect(noStackPreview.order.find((e) => e.id === "ENG-2")?.verdict).toMatchObject({
      kind: "skip",
      code: "waiting",
    });
  });

  it("enforces maxPullsPerStack and linear path constraints in lightweight stack mode", () => {
    const vocab = resolveLabelVocabulary({
      labelPrefix: "sandcastle",
      labels: { awaitingHuman: "sandcastle:awaiting-human-test" },
    });
    const policy: QueuePolicy = {
      ...DEFAULT_QUEUE_POLICY,
      ticketFilter: "leaf",
      stackMode: "branch",
      maxStacks: 2,
      maxPullsPerStack: 2,
      branchPrefix: "sandcastle/",
      labels: vocab,
      lightweightStack: true,
      approval: { checkName: "factory/independent-review", appSlug: null, required: false },
    };

    const t1 = makeTicket("ENG-1", {
      labels: ["ready-for-agent", "sandcastle:run", "sandcastle:awaiting-human-test"],
      blocking: { status: "loaded", items: [{ id: "ENG-2", displayId: "ENG-2", externalScope: null, state: "open" }] },
    });
    const t2 = makeTicket("ENG-2", {
      labels: ["ready-for-agent", "sandcastle:run", "sandcastle:awaiting-human-test"],
      blockedBy: { status: "loaded", items: [{ id: "ENG-1", displayId: "ENG-1", externalScope: null, state: "open" }] },
      blocking: { status: "loaded", items: [{ id: "ENG-3", displayId: "ENG-3", externalScope: null, state: "open" }] },
    });
    const t3 = makeTicket("ENG-3", {
      blockedBy: { status: "loaded", items: [{ id: "ENG-2", displayId: "ENG-2", externalScope: null, state: "open" }] },
    });

    const preview = previewQueue({
      trackerType: "linear",
      scope: "ENG",
      tickets: [t1, t2, t3],
      explicit: null,
      defaultBranch: loaded({ name: "main", sha: MAIN_SHA }),
      pulls: loaded([]),
      stacks: loaded([]),
      policy,
    });

    expect(preview.next).toBeNull();
    expect(preview.order.find((e) => e.id === "ENG-3")?.verdict).toMatchObject({
      kind: "skip",
      code: "limit",
    });
  });
});
