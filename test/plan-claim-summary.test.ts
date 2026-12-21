import { describe, expect, it } from "vitest";
import { describeSkippedPlanClaim } from "../src/core/plan-claim-summary.ts";
import type { QueuePreview } from "../src/core/queue-preview.ts";

const makePreview = (overrides: Partial<QueuePreview> = {}): QueuePreview => ({
  order: [],
  next: null,
  nextReason: "No queued ticket can run.",
  explicit: null,
  cycles: [],
  stacks: [],
  limits: { maxStacks: 3, maxPullsPerStack: 3 },
  evidenceGaps: [],
  reconciliation: [],
  notQueuedCount: 0,
  ...overrides,
});

describe("describeSkippedPlanClaim", () => {
  it("produces a warning naming the ticket and a run-page summary when an explicit ticket is refused", () => {
    const preview = makePreview({
      nextReason: "#7 was requested but cannot run: 3 of 3 stacks are open; a new stack waits for a human merge.",
      explicit: {
        id: "7",
        displayId: "#7",
        title: "Add a greeting script",
        verdict: {
          kind: "skip",
          code: "limit",
          reason: "3 of 3 stacks are open; a new stack waits for a human merge",
        },
      },
    });

    const result = describeSkippedPlanClaim({ preview, secrets: [] });

    expect(result.warning).toBe(
      "#7 was requested but cannot run: 3 of 3 stacks are open; a new stack waits for a human merge.",
    );
    expect(result.skipReason).toBe(
      "#7 was requested but cannot run: 3 of 3 stacks are open; a new stack waits for a human merge.",
    );
    expect(result.markdown).toContain("## Sandcastle plan & claim");
    expect(result.markdown).toContain("No ticket was started.");
    expect(result.markdown).toContain("#7");
    expect(result.markdown).toContain("Add a greeting script");
    expect(result.markdown).toContain("3 of 3 stacks are open; a new stack waits for a human merge.");
  });

  it("names the requested ticket in the warning even when nextReason describes another active run", () => {
    const preview = makePreview({
      nextReason: "One ticket runs at a time, and #5 is owned by an active run.",
      explicit: {
        id: "7",
        displayId: "#7",
        title: "Add a greeting script",
        verdict: {
          kind: "eligible",
          action: { kind: "start", base: { branch: "main", sha: "a".repeat(40), stack: null } },
        },
      },
    });

    const result = describeSkippedPlanClaim({ preview, secrets: [] });

    expect(result.warning).toBe(
      "#7 was requested but cannot run: One ticket runs at a time, and #5 is owned by an active run.",
    );
    expect(result.skipReason).toBe(result.warning);
    expect(result.markdown).toContain("#7 — Add a greeting script");
    expect(result.markdown).toContain("One ticket runs at a time, and #5 is owned by an active run.");
  });

  it("writes a plain note with no warning when no ticket was asked for and the queue is empty", () => {
    const preview = makePreview({
      order: [],
      nextReason: "No queued ticket can run.",
      explicit: null,
    });

    const result = describeSkippedPlanClaim({ preview, secrets: [] });

    expect(result.warning).toBeUndefined();
    expect(result.skipReason).toBe("No queued ticket can run.");
    expect(result.markdown).toContain("No ticket was started.");
    expect(result.markdown).toContain("The queue is empty");
    expect(result.markdown).not.toContain("### Queue");
  });

  it("shows the specific skip reason instead of claiming an empty queue when order is empty but another run is active", () => {
    const preview = makePreview({
      order: [],
      nextReason: "One ticket runs at a time, and #5 is owned by an active run.",
      explicit: null,
    });

    const result = describeSkippedPlanClaim({ preview, secrets: [] });

    expect(result.warning).toBeUndefined();
    expect(result.skipReason).toBe("One ticket runs at a time, and #5 is owned by an active run.");
    expect(result.markdown).toContain("No ticket was started. One ticket runs at a time, and #5 is owned by an active run.");
    expect(result.markdown).not.toContain("The queue is empty");
  });

  it("lists why queued tickets could not run when no specific ticket was asked for, still without a warning", () => {
    const preview = makePreview({
      order: [
        {
          id: "7",
          displayId: "#7",
          title: "Add a greeting | script",
          verdict: {
            kind: "skip",
            code: "limit",
            reason: "3 of 3 stacks are open; a new stack waits for a human merge",
          },
        },
        {
          id: "8",
          displayId: "#8",
          title: "Follow-up task",
          verdict: {
            kind: "skip",
            code: "waiting",
            reason: "blocked by #7",
          },
        },
      ],
      nextReason: "No queued ticket can run.",
      explicit: null,
      evidenceGaps: ["Independent approvals: no review App is configured."],
    });

    const result = describeSkippedPlanClaim({ preview, secrets: [] });

    expect(result.warning).toBeUndefined();
    expect(result.markdown).toContain("No ticket was started. No queued ticket can run.");
    expect(result.markdown).toContain("### Queue");
    expect(result.markdown).toContain(
      "| #7 | Add a greeting \\| script | skip (limit): 3 of 3 stacks are open; a new stack waits for a human merge |",
    );
    expect(result.markdown).toContain("| #8 | Follow-up task | skip (waiting): blocked by #7 |");
    expect(result.markdown).toContain("### Evidence gaps");
    expect(result.markdown).toContain("- Independent approvals: no review App is configured.");
  });

  it("redacts secrets, defuses @mentions, and escapes <details> tags in explicit refusal output", () => {
    const secret = "super-secret-plan-token-999";
    const ghToken = ["gh", "p_", "A".repeat(24)].join("");
    const preview = makePreview({
      nextReason: `#7 was requested but cannot run: waiting on @alice and @org/team with ${secret} and <details><summary>spoof</summary></details>.`,
      explicit: {
        id: "7",
        displayId: "#7",
        title: `Fix @bob auth using ${ghToken} and mail alice@example.com <details>hidden</details>`,
        verdict: {
          kind: "skip",
          code: "waiting",
          reason: `waiting on @alice and @org/team with ${secret} and <details><summary>spoof</summary></details>`,
        },
      },
      evidenceGaps: [`Check @ops token ${secret} <summary>fake</summary>`],
    });

    const result = describeSkippedPlanClaim({ preview, secrets: [secret] });

    for (const surface of [result.markdown, result.warning ?? "", result.skipReason]) {
      expect(surface).not.toContain(secret);
      expect(surface).not.toContain(ghToken);
      expect(surface).not.toMatch(/(^|[^A-Za-z0-9_])@[A-Za-z0-9]/);
      expect(surface).not.toMatch(/<\/?\s*(?:details|summary)\b/i);
    }
    expect(result.markdown).toContain("[redacted]");
    expect(result.markdown).toContain("@\u200bbob");
    expect(result.markdown).toContain("alice@example.com");
    expect(result.markdown).toContain("&lt;details&gt;");
    expect(result.warning).toContain("@\u200balice");
    expect(result.warning).toContain("@\u200borg/team");
  });

  it("redacts secrets, defuses @mentions, and escapes <details> tags in queue table rows", () => {
    const secret = "queue-table-secret-value";
    const preview = makePreview({
      order: [
        {
          id: "12",
          displayId: "#12",
          title: `Notify @carol with ${secret} <details>x</details>`,
          verdict: {
            kind: "skip",
            code: "waiting",
            reason: `blocked by @dave using ${secret} <summary>y</summary>`,
          },
        },
      ],
      nextReason: "No queued ticket can run.",
      explicit: null,
    });

    const result = describeSkippedPlanClaim({ preview, secrets: [secret] });

    expect(result.warning).toBeUndefined();
    expect(result.markdown).not.toContain(secret);
    expect(result.markdown).not.toMatch(/(^|[^A-Za-z0-9_])@[A-Za-z0-9]/);
    expect(result.markdown).not.toMatch(/<\/?\s*(?:details|summary)\b/i);
    expect(result.markdown).toContain("@\u200bcarol");
    expect(result.markdown).toContain("@\u200bdave");
    expect(result.markdown).toContain("[redacted]");
    expect(result.markdown).toContain("&lt;details&gt;");
  });
});
