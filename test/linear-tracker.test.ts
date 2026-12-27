import { describe, expect, it } from "vitest";
import {
  createLinearReadOnlyTransport,
  createLinearTransport,
  ensureLinearLabel,
  fetchLinearBlockerRefs,
  fetchLinearIssue,
  fetchLinearTeams,
} from "../src/adapters/linear-http.ts";
import {
  createLinearIssueTracker,
  createReadOnlyLinearIssueTracker,
} from "../src/adapters/linear-tracker.ts";
import { DEFAULT_QUEUE_POLICY, resolveLabelVocabulary, type QueuePolicy } from "../src/core/issue-tracker.ts";
import { MAX_PARENT_DESCRIPTION_CHARS } from "../src/core/linear-tracker.ts";
import { previewQueue } from "../src/core/queue-preview.ts";
import { createFakeLinearServer } from "./helpers/fake-linear.ts";

const API_KEY = "test-linear-api-key-99999";
const MAIN_SHA = "1111222233334444555566667777888899990000";

describe("Linear GraphQL client quirks", () => {
  it("sends bare Authorization key without Bearer and checks res.ok before parsing JSON", async () => {
    let seenAuth: string | null = null;
    const htmlErrorFetch: typeof fetch = (_input, init) => {
      seenAuth = new Headers(init?.headers).get("Authorization");
      return Promise.resolve(
        new Response("<html>502 Bad Gateway</html>", { status: 502, statusText: "Bad Gateway" }),
      );
    };

    const transport = createLinearReadOnlyTransport(API_KEY, { fetchFn: htmlErrorFetch });
    await expect(transport("query GetIssue($id: String!) { issue(id: $id) { id } }", { id: "ENG-1" })).rejects.toThrow(
      /HTTP 502 Bad Gateway \(operation: GetIssue\)/,
    );
    expect(seenAuth).toBe(API_KEY);
    expect(seenAuth).not.toMatch(/^Bearer\s/i);
  });

  it("refuses mutations on the read-only transport", async () => {
    const server = createFakeLinearServer([], { apiKey: API_KEY });
    const roTransport = createLinearReadOnlyTransport(API_KEY, { fetchFn: server.fetchFn });

    await expect(
      roTransport("mutation AddComment($issueId: String!, $body: String!) { commentCreate { success } }", {}),
    ).rejects.toThrow(/read-only/i);
    expect(server.requests).toHaveLength(0);
  });

  it("reads n.issue.identifier (not relatedIssue) from inverseRelations to prevent false self-blocking cycles", async () => {
    const server = createFakeLinearServer(
      [
        { id: "ENG-10", title: "Blocker" },
        { id: "ENG-11", title: "Dependant", blockedBy: ["ENG-10"] },
      ],
      { apiKey: API_KEY },
    );
    const transport = createLinearReadOnlyTransport(API_KEY, { fetchFn: server.fetchFn });
    const blockers = await fetchLinearBlockerRefs(transport, "ENG-11");
    expect(blockers.map((b) => b.id)).toEqual(["ENG-10"]);
  });

  it("falls back cleanly when parent selection fails and flags parentFetchFailed", async () => {
    const server = createFakeLinearServer(
      [
        { id: "ENG-1", title: "Parent" },
        { id: "ENG-2", title: "Child", parentId: "ENG-1" },
      ],
      { apiKey: API_KEY, failParentFor: ["ENG-2"] },
    );
    const transport = createLinearReadOnlyTransport(API_KEY, { fetchFn: server.fetchFn });
    const issue = await fetchLinearIssue(transport, "ENG-2");
    expect(issue).not.toBeNull();
    expect(issue?.id).toBe("ENG-2");
    expect(issue?.parent).toBeNull();
    expect(issue?.parentFetchFailed).toBe(true);
  });

  it("handles concurrent ensureLabel races on both thrown error and null issueLabel responses", async () => {
    const serverThrow = createFakeLinearServer([], { apiKey: API_KEY, labelCreateRaceMode: "throw-then-exists" });
    const idFromThrow = await ensureLinearLabel(
      createLinearTransport(API_KEY, { fetchFn: serverThrow.fetchFn }),
      "team-uuid-0001",
      "factory:implementing",
      "#5e6ad2",
    );
    expect(idFromThrow).toMatch(/^label-uuid-/);

    const serverNull = createFakeLinearServer([], { apiKey: API_KEY, labelCreateRaceMode: "null-then-exists" });
    const idFromNull = await ensureLinearLabel(
      createLinearTransport(API_KEY, { fetchFn: serverNull.fetchFn }),
      "team-uuid-0001",
      "factory:implementing",
      "#5e6ad2",
    );
    expect(idFromNull).toMatch(/^label-uuid-/);

    const serverFail = createFakeLinearServer([], { apiKey: API_KEY, labelCreateRaceMode: "always-fail" });
    await expect(
      ensureLinearLabel(
        createLinearTransport(API_KEY, { fetchFn: serverFail.fetchFn }),
        "team-uuid-0001",
        "factory:implementing",
        "#5e6ad2",
      ),
    ).rejects.toThrow(/Label limit reached/);
  });

  it("paginates workspace teams via ListTeams", async () => {
    const server = createFakeLinearServer([], {
      apiKey: API_KEY,
      pageSize: 1,
      teams: [
        { id: "team-uuid-eng", key: "ENG" },
        { id: "team-uuid-ops", key: "OPS" },
      ],
    });
    const transport = createLinearReadOnlyTransport(API_KEY, { fetchFn: server.fetchFn });
    const teams = await fetchLinearTeams(transport);
    expect(teams).toEqual([
      { id: "team-uuid-eng", key: "ENG" },
      { id: "team-uuid-ops", key: "OPS" },
    ]);
    expect(server.requests.filter((r) => r.operation === "ListTeams")).toHaveLength(2);
  });
});

describe("Linear IssueTracker adapter", () => {
  it("resolves transitive blockedBy in targeted mode, fetching each issue once even in diamonds, and preserves done precedence", async () => {
    const server = createFakeLinearServer(
      [
        {
          id: "ENG-1",
          title: "Root done with stuck active label",
          labels: ["ready-for-agent", "sandcastle:run", "sandcastle:in-progress", "sandcastle:done"],
          state: "open",
        },
        {
          id: "ENG-2",
          title: "Mid left",
          labels: ["ready-for-agent", "sandcastle:run"],
          blockedBy: ["ENG-1"],
        },
        {
          id: "ENG-3",
          title: "Mid right",
          labels: ["ready-for-agent", "sandcastle:run"],
          blockedBy: ["ENG-1"],
        },
        {
          id: "ENG-4",
          title: "Target leaf",
          labels: ["ready-for-agent", "sandcastle:run"],
          blockedBy: ["ENG-2", "ENG-3"],
        },
        {
          id: "ENG-99",
          title: "Unrelated team issue",
          labels: ["ready-for-agent", "sandcastle:run"],
        },
      ],
      { apiKey: API_KEY, teamKey: "ENG" },
    );

    const vocab = resolveLabelVocabulary({
      labelPrefix: "sandcastle",
      labels: { implementing: "sandcastle:in-progress", awaitingHuman: "sandcastle:awaiting-human-test" },
    });
    const tracker = createReadOnlyLinearIssueTracker({
      request: createLinearReadOnlyTransport(API_KEY, { fetchFn: server.fetchFn }),
      defaultBranch: { name: "main", sha: MAIN_SHA },
      doneLabel: "sandcastle:done",
      policy: { ...DEFAULT_QUEUE_POLICY, ticketFilter: "leaf", labels: vocab },
    });

    const snapshot = await tracker.readQueueSnapshot({ targetTicketIds: ["ENG-4"] });
    // ENG-99 must not be loaded in targeted mode; ENG-1 must be fetched only once despite diamond paths.
    expect(snapshot.tickets.map((t) => t.id).sort()).toEqual(["ENG-1", "ENG-2", "ENG-3", "ENG-4"]);
    const eng1Fetches = server.requests.filter((r) => r.operation === "GetIssue" && r.variables.id === "ENG-1");
    expect(eng1Fetches).toHaveLength(1);
    expect(server.mutations).toHaveLength(0);

    // ENG-1 has sandcastle:done winning over stuck sandcastle:in-progress, so ENG-2 unblocks!
    const preview = previewQueue(snapshot);
    expect(preview.order.find((e) => e.id === "ENG-1")?.verdict).toMatchObject({ kind: "skip", code: "complete" });
    expect(preview.next?.id).toBe("ENG-2");
  });

  it("supports optional lightweight stack mode where awaiting-human-test unblocks dependants onto the blocker branch", async () => {
    const server = createFakeLinearServer(
      [
        {
          id: "ENG-10",
          title: "Base ticket",
          labels: ["ready-for-agent", "sandcastle:run", "sandcastle:awaiting-human-test"],
          branchName: "sandcastle/ENG-10",
        },
        {
          id: "ENG-11",
          title: "Stacked dependant",
          labels: ["ready-for-agent", "sandcastle:run"],
          blockedBy: ["ENG-10"],
        },
      ],
      { apiKey: API_KEY, teamKey: "ENG" },
    );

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

    const tracker = createReadOnlyLinearIssueTracker({
      teamKey: "ENG",
      request: createLinearReadOnlyTransport(API_KEY, { fetchFn: server.fetchFn }),
      defaultBranch: { name: "main", sha: MAIN_SHA },
      policy,
    });

    const preview = previewQueue(await tracker.readQueueSnapshot());
    expect(server.mutations).toHaveLength(0);
    expect(preview.next?.id).toBe("ENG-11");
    expect(preview.next?.action).toEqual({
      kind: "start",
      base: { branch: "sandcastle/ENG-10", sha: MAIN_SHA, stack: "sandcastle/ENG-10" },
    });
  });

  it("uses internal UUID for mutations, preserves checkpoint/non-stage labels, refuses mutating done, and truncates long parent specs", async () => {
    const longParentBody = "x".repeat(MAX_PARENT_DESCRIPTION_CHARS + 120);
    const server = createFakeLinearServer(
      [
        { id: "ENG-1", title: "Huge Parent", description: longParentBody, subIssueCount: 2 },
        {
          id: "ENG-2",
          uuid: "uuid-eng-2-real",
          title: "Active Work",
          parentId: "ENG-1",
          labels: ["ready-for-agent", "sandcastle:run", "sandcastle:checkpoint", "backend"],
        },
        {
          id: "ENG-3",
          uuid: "uuid-eng-3-done",
          title: "Completed Work",
          labels: ["ready-for-agent", "sandcastle:run", "sandcastle:done"],
        },
      ],
      { apiKey: API_KEY, teamKey: "ENG" },
    );

    const vocab = resolveLabelVocabulary({ labelPrefix: "sandcastle" });
    const tracker = createLinearIssueTracker({
      teamKey: "ENG",
      request: createLinearTransport(API_KEY, { fetchFn: server.fetchFn }),
      doneLabel: "sandcastle:done",
      policy: { ...DEFAULT_QUEUE_POLICY, labels: vocab },
    });

    const parent = await tracker.readParentSpec("ENG-1");
    expect(parent?.body.length).toBeLessThan(longParentBody.length);
    expect(parent?.body).toContain(`[Parent description truncated at ${MAX_PARENT_DESCRIPTION_CHARS} characters.]`);

    const transition = await tracker.setStage("ENG-2", "implementing");
    expect(transition.changed).toBe(true);
    expect(server.issuesById.get("ENG-2")?.labels.map((l) => l.name)).toEqual([
      "ready-for-agent",
      "sandcastle:run",
      "sandcastle:checkpoint",
      "backend",
      "sandcastle:implementing",
    ]);

    // Verify UUID (not identifier) was sent to SetLabels mutation.
    const setLabelsCall = server.mutations.find((m) => m.operation === "SetLabels");
    expect(setLabelsCall?.variables.id).toBe("uuid-eng-2-real");

    // Refuses to silently mutate a ticket marked done.
    await expect(tracker.setStage("ENG-3", "implementing")).rejects.toThrow(/done/i);

    // Handover uses UUID as issueId.
    const handover = await tracker.postHandover("ENG-2", "Ready for human testing.");
    expect(handover.ticketId).toBe("ENG-2");
    expect(handover.commentId).toBeDefined();
    const commentCall = server.mutations.find((m) => m.operation === "AddComment");
    expect(commentCall?.variables.issueId).toBe("uuid-eng-2-real");
  });

  it("idempotently attaches pull request URLs via attachmentCreate using internal UUID with zero comments", async () => {
    const server = createFakeLinearServer(
      [
        {
          id: "ENG-12",
          uuid: "uuid-eng-12-real",
          title: "Attach PR URL",
          labels: ["ready-for-agent", "factory:run", "factory:awaiting-human"],
        },
      ],
      { apiKey: API_KEY, teamKey: "ENG" },
    );

    const tracker = createLinearIssueTracker({
      teamKey: "ENG",
      request: createLinearTransport(API_KEY, { fetchFn: server.fetchFn }),
    });

    const prUrl = "https://github.com/example-org/example-repo/pull/41";
    const first = await tracker.linkPullRequest("ENG-12", { url: prUrl });
    expect(first).toMatchObject({
      ticketId: "ENG-12",
      linked: true,
      url: prUrl,
    });
    expect(first.attachmentId).toBeDefined();

    // Re-attaching the same PR URL (e.g. after Restack or Formal Change Request repair) is idempotent.
    const second = await tracker.linkPullRequest("ENG-12", { url: prUrl, title: "PR #41 updated title" });
    expect(second).toEqual({
      ticketId: "ENG-12",
      linked: true,
      attachmentId: first.attachmentId,
      url: prUrl,
    });

    const attachmentCalls = server.mutations.filter((m) => m.operation === "CreateAttachment");
    expect(attachmentCalls).toHaveLength(2);
    expect(attachmentCalls[0]?.variables).toEqual({
      issueId: "uuid-eng-12-real",
      url: prUrl,
      title: "Pull Request #41",
    });
    expect(attachmentCalls[1]?.variables).toEqual({
      issueId: "uuid-eng-12-real",
      url: prUrl,
      title: "PR #41 updated title",
    });

    // Only one attachment stored and zero comments posted.
    expect(server.issuesById.get("ENG-12")?.attachments).toEqual([
      { id: first.attachmentId, url: prUrl, title: "PR #41 updated title" },
    ]);
    expect(server.issuesById.get("ENG-12")?.comments).toEqual([]);
  });

  it("throws when attachmentCreate fails or when the issue does not exist", async () => {
    const server = createFakeLinearServer(
      [{ id: "ENG-13", uuid: "uuid-eng-13-real", title: "Failing attachment" }],
      { apiKey: API_KEY, teamKey: "ENG", failAttachmentFor: ["ENG-13"] },
    );
    const tracker = createLinearIssueTracker({
      teamKey: "ENG",
      request: createLinearTransport(API_KEY, { fetchFn: server.fetchFn }),
    });

    await expect(
      tracker.linkPullRequest("ENG-13", { url: "https://github.com/example-org/example-repo/pull/99" }),
    ).rejects.toThrow(/attachmentCreate failed/i);
    await expect(
      tracker.linkPullRequest("ENG-999", { url: "https://github.com/example-org/example-repo/pull/99" }),
    ).rejects.toThrow(/not found/i);
  });

  it("marks a ticket done atomically via UUID, creates missing done label race-safely, removes awaiting-human and run, preserves unrelated labels, leaves native state untouched, and keeps done-label protection", async () => {
    const server = createFakeLinearServer(
      [
        {
          id: "ENG-14",
          uuid: "uuid-eng-14-real",
          title: "Merged task",
          stateType: "started",
          labels: ["ready-for-agent", "sandcastle:run", "sandcastle:awaiting-human-test", "backend", "priority:high"],
        },
      ],
      { apiKey: API_KEY, teamKey: "ENG", labelCreateRaceMode: "throw-then-exists" },
    );

    const vocab = resolveLabelVocabulary({
      labelPrefix: "sandcastle",
      labels: { awaitingHuman: "sandcastle:awaiting-human-test" },
    });
    const tracker = createLinearIssueTracker({
      teamKey: "ENG",
      request: createLinearTransport(API_KEY, { fetchFn: server.fetchFn }),
      doneLabel: "sandcastle:done",
      policy: { ...DEFAULT_QUEUE_POLICY, labels: vocab },
    });

    const result = await tracker.markDone("ENG-14");
    expect(result).toEqual({
      ticketId: "ENG-14",
      changed: true,
      addedLabels: ["sandcastle:done"],
      removedLabels: ["sandcastle:run", "sandcastle:awaiting-human-test"],
    });

    // Uses internal UUID, preserves unrelated domain/project labels, removes awaiting-human and run, and never changes native workflow state.
    const setLabelsCalls = server.mutations.filter((m) => m.operation === "SetLabels");
    expect(setLabelsCalls).toHaveLength(1);
    expect(setLabelsCalls[0]?.variables.id).toBe("uuid-eng-14-real");
    expect(setLabelsCalls[0]?.variables).not.toHaveProperty("stateId");
    expect(server.issuesById.get("ENG-14")?.labels.map((l) => l.name)).toEqual([
      "ready-for-agent",
      "backend",
      "priority:high",
      "sandcastle:done",
    ]);
    expect(server.issuesById.get("ENG-14")?.stateType).toBe("started");
    expect(server.issuesById.get("ENG-14")?.comments).toEqual([]);

    // Repeating markDone is an idempotent no-op with zero extra mutations.
    const mutationsAfterFirst = server.mutations.length;
    const repeat = await tracker.markDone("ENG-14");
    expect(repeat).toEqual({
      ticketId: "ENG-14",
      changed: false,
      addedLabels: [],
      removedLabels: [],
    });
    expect(server.mutations).toHaveLength(mutationsAfterFirst);

    // Fail-closed done-label protection still refuses stage mutations after reconciliation.
    await expect(tracker.setStage("ENG-14", "implementing")).rejects.toThrow(/done/i);
    await expect(tracker.setStage("ENG-14", "blocked")).rejects.toThrow(/done/i);
    await expect(tracker.markDone("ENG-999")).rejects.toThrow(/not found/i);
  });

  it("refuses as a zero-mutation no-op when markDone sees a concurrent blocked, active, conflicting, unlabelled, natively canceled, or already-done issue", async () => {
    const server = createFakeLinearServer(
      [
        {
          id: "ENG-20",
          uuid: "uuid-eng-20",
          title: "Blocked concurrently",
          stateType: "started",
          labels: ["ready-for-agent", "factory:run", "factory:blocked"],
        },
        {
          id: "ENG-21",
          uuid: "uuid-eng-21",
          title: "Active concurrently",
          stateType: "started",
          labels: ["ready-for-agent", "factory:run", "factory:implementing"],
        },
        {
          id: "ENG-22",
          uuid: "uuid-eng-22",
          title: "Conflicting concurrently",
          stateType: "started",
          labels: ["ready-for-agent", "factory:run", "factory:awaiting-human", "factory:blocked"],
        },
        {
          id: "ENG-23",
          uuid: "uuid-eng-23",
          title: "Unlabelled concurrently",
          stateType: "started",
          labels: ["ready-for-agent", "factory:run"],
        },
        {
          id: "ENG-24",
          uuid: "uuid-eng-24",
          title: "Canceled natively",
          stateType: "canceled",
          labels: ["ready-for-agent", "factory:run", "factory:awaiting-human"],
        },
        {
          id: "ENG-25",
          uuid: "uuid-eng-25",
          title: "Completed natively and already done",
          stateType: "completed",
          labels: ["ready-for-agent", "factory:awaiting-human", "factory:done"],
        },
        {
          id: "ENG-26",
          uuid: "uuid-eng-26",
          title: "Completed natively while blocked",
          stateType: "completed",
          labels: ["ready-for-agent", "factory:run", "factory:blocked"],
        },
      ],
      { apiKey: API_KEY, teamKey: "ENG" },
    );

    const tracker = createLinearIssueTracker({
      teamKey: "ENG",
      request: createLinearTransport(API_KEY, { fetchFn: server.fetchFn }),
    });

    for (const id of ["ENG-20", "ENG-21", "ENG-22", "ENG-23", "ENG-24", "ENG-25", "ENG-26"]) {
      const res = await tracker.markDone(id);
      expect(res).toEqual({ ticketId: id, changed: false, addedLabels: [], removedLabels: [] });
    }
    expect(server.mutations).toEqual([]);
  });

  it("reads natively completed issues in queue discovery and marks a stale awaiting-human one done without touching its native state", async () => {
    const server = createFakeLinearServer(
      [
        {
          id: "ENG-30",
          uuid: "uuid-eng-30",
          title: "Completed by Linear's GitHub integration",
          stateType: "completed",
          labels: ["ready-for-agent", "factory:run", "factory:awaiting-human", "backend"],
        },
        { id: "ENG-31", title: "Canceled", stateType: "canceled", labels: ["ready-for-agent", "factory:awaiting-human"] },
      ],
      { apiKey: API_KEY, teamKey: "ENG" },
    );
    const queries: string[] = [];
    const tracker = createLinearIssueTracker({
      teamKey: "ENG",
      request: createLinearTransport(API_KEY, {
        fetchFn: (input, init) => {
          if (typeof init?.body === "string") queries.push((JSON.parse(init.body) as { query: string }).query);
          return server.fetchFn(input, init);
        },
      }),
    });

    const snapshot = await tracker.readQueueSnapshot();
    expect(snapshot.tickets.map(({ id, state, nativeStateType }) => ({ id, state, nativeStateType }))).toEqual([
      { id: "ENG-30", state: "closed", nativeStateType: "completed" },
      { id: "ENG-31", state: "closed", nativeStateType: "canceled" },
    ]);
    // The double ignores filters, but Linear would hide these issues if the query filtered on the workflow state.
    expect(queries.find((query) => query.includes("GetTeamIssues"))).toContain("filter: { team: { key: { eq: $teamKey } } }");

    expect(await tracker.markDone("ENG-30")).toEqual({
      ticketId: "ENG-30",
      changed: true,
      addedLabels: ["factory:done"],
      removedLabels: ["factory:run", "factory:awaiting-human"],
    });
    expect(server.issuesById.get("ENG-30")?.labels.map((label) => label.name)).toEqual(["ready-for-agent", "backend", "factory:done"]);
    expect(server.issuesById.get("ENG-30")?.stateType).toBe("completed");
    expect(server.mutations.map((mutation) => mutation.operation).sort()).toEqual(["CreateLabel", "SetLabels"]);
  });

  it("auto-discovers a single-team workspace during queue discovery and caches the team ID for subsequent reads and writes", async () => {
    const server = createFakeLinearServer(
      [
        {
          id: "OPS-10",
          uuid: "uuid-ops-10",
          title: "Deliver feature",
          teamKey: "OPS",
          labels: ["ready-for-agent", "factory:run"],
        },
      ],
      {
        apiKey: API_KEY,
        teams: [{ id: "team-uuid-ops", key: "OPS" }],
      },
    );

    const tracker = createLinearIssueTracker({
      request: createLinearTransport(API_KEY, { fetchFn: server.fetchFn }),
      defaultBranch: { name: "main", sha: MAIN_SHA },
    });

    const firstSnapshot = await tracker.readQueueSnapshot();
    expect(firstSnapshot.scope).toBe("OPS");
    expect(firstSnapshot.tickets.map((t) => t.id)).toEqual(["OPS-10"]);
    expect(server.mutations).toHaveLength(0);
    expect(server.requests.filter((r) => r.operation === "ListTeams")).toHaveLength(1);

    // Subsequent queue discovery on the same instance reuses the discovered team without re-querying ListTeams.
    const secondSnapshot = await tracker.readQueueSnapshot();
    expect(secondSnapshot.scope).toBe("OPS");
    expect(server.requests.filter((r) => r.operation === "ListTeams")).toHaveLength(1);

    // Subsequent stage transition reuses the cached team ID without querying GetTeam.
    const claimed = await tracker.setStage("OPS-10", "implementing");
    expect(claimed.changed).toBe(true);
    expect(server.requests.filter((r) => r.operation === "GetTeam")).toHaveLength(0);
    const findLabelCall = server.requests.find((r) => r.operation === "FindLabel");
    expect(findLabelCall?.variables.teamId).toBe("team-uuid-ops");
  });

  it("fails closed when teamKey is omitted in multi-team or zero-team workspaces", async () => {
    const multiServer = createFakeLinearServer(
      [
        { id: "OPS-1", title: "OPS task", teamKey: "OPS", labels: ["ready-for-agent", "factory:run"] },
        { id: "ENG-1", title: "ENG task", teamKey: "ENG", labels: ["ready-for-agent", "factory:run"] },
      ],
      {
        apiKey: API_KEY,
        teams: [
          { id: "team-uuid-ops", key: "OPS" },
          { id: "team-uuid-eng", key: "ENG" },
        ],
      },
    );
    const multiTracker = createReadOnlyLinearIssueTracker({
      request: createLinearReadOnlyTransport(API_KEY, { fetchFn: multiServer.fetchFn }),
      defaultBranch: { name: "main", sha: MAIN_SHA },
    });
    await expect(multiTracker.readQueueSnapshot()).rejects.toThrow(/ENG, OPS[\s\S]*tracker\.teamKey/);
    expect(multiServer.mutations).toHaveLength(0);

    const emptyServer = createFakeLinearServer([], {
      apiKey: API_KEY,
      teams: [],
    });
    const emptyTracker = createReadOnlyLinearIssueTracker({
      request: createLinearReadOnlyTransport(API_KEY, { fetchFn: emptyServer.fetchFn }),
      defaultBranch: { name: "main", sha: MAIN_SHA },
    });
    await expect(emptyTracker.readQueueSnapshot()).rejects.toThrow(/no linear teams/i);
    expect(emptyServer.mutations).toHaveLength(0);
  });

  it("infers the team key from explicit and targeted ticket IDs in multi-team workspaces without teamKey", async () => {
    const server = createFakeLinearServer(
      [
        { id: "ENG-10", title: "Other team task", teamKey: "ENG", labels: ["ready-for-agent", "factory:run"] },
        {
          id: "OPS-249",
          title: "Completed blocker",
          teamKey: "OPS",
          state: "closed",
          labels: ["ready-for-agent", "factory:run", "factory:done"],
        },
        {
          id: "OPS-250",
          uuid: "uuid-ops-250",
          title: "Explicit target",
          teamKey: "OPS",
          labels: ["ready-for-agent", "factory:run"],
          blockedBy: ["OPS-249"],
        },
      ],
      {
        apiKey: API_KEY,
        teams: [
          { id: "team-uuid-eng", key: "ENG" },
          { id: "team-uuid-ops", key: "OPS" },
        ],
      },
    );

    const tracker = createLinearIssueTracker({
      request: createLinearTransport(API_KEY, { fetchFn: server.fetchFn }),
      defaultBranch: { name: "main", sha: MAIN_SHA },
    });

    // Explicit ticket lookup infers OPS without querying ListTeams.
    const explicitSnapshot = await tracker.readQueueSnapshot({ explicitTicketId: "OPS-250" });
    expect(explicitSnapshot.scope).toBe("OPS");
    expect(explicitSnapshot.explicit).toEqual({ id: "OPS-250", displayId: "OPS-250", status: "found" });
    expect(explicitSnapshot.tickets.map((t) => t.id).sort()).toEqual(["OPS-249", "OPS-250"]);
    expect(server.requests.filter((r) => r.operation === "ListTeams")).toHaveLength(0);

    // Targeted ticket lookup also infers OPS without querying ListTeams.
    const targetedSnapshot = await tracker.readQueueSnapshot({ targetTicketIds: ["OPS-250"] });
    expect(targetedSnapshot.scope).toBe("OPS");
    expect(targetedSnapshot.tickets.map((t) => t.id).sort()).toEqual(["OPS-249", "OPS-250"]);
    expect(server.requests.filter((r) => r.operation === "ListTeams")).toHaveLength(0);

    // Stage transition resolves OPS's team ID in a multi-team workspace without configured teamKey.
    const transitioned = await tracker.setStage("OPS-250", "implementing");
    expect(transitioned.changed).toBe(true);
    const findLabelCall = server.requests.find((r) => r.operation === "FindLabel");
    expect(findLabelCall?.variables.teamId).toBe("team-uuid-ops");

    // Un-targeted queue discovery afterwards still fails closed because the workspace has multiple teams.
    await expect(tracker.readQueueSnapshot()).rejects.toThrow(/ENG, OPS[\s\S]*tracker\.teamKey/);
  });
});
