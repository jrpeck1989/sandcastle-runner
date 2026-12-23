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
  formatLinearAttachmentTitle,
  inferTeamKeyFromTicketId,
  MAX_LINEAR_ATTACHMENT_TITLE_CHARS,
  MAX_PARENT_DESCRIPTION_CHARS,
  normalizeLinearTeamKey,
  planLinearStageLabelTransition,
  resolveLinearTicketState,
  resolveSingleLinearTeam,
  truncateParentDescription,
} from "../src/core/linear-tracker.ts";
import {
  appendMarkdownHandoverComment,
  parseMarkdownTicket,
  updateMarkdownTicketLabels,
} from "../src/core/local-markdown.ts";
import { loaded } from "../src/core/pull-evidence.ts";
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
