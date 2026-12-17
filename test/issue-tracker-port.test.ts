import { describe, expect, it } from "vitest";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import {
  filterTrustedComments,
  planStageLabelTransition,
  queuePolicyFromConfig,
  resolveLabelVocabulary,
  type TicketComment,
} from "../src/core/issue-tracker.ts";

describe("label vocabulary resolution", () => {
  it("builds default labels from labelPrefix and applies per-key label overrides", () => {
    const defaults = resolveLabelVocabulary();
    expect(defaults).toEqual({
      run: "factory:run",
      implementing: "factory:implementing",
      reviewing: "factory:reviewing",
      awaitingHuman: "factory:awaiting-human",
      fixing: "factory:fixing",
      blocked: "factory:blocked",
      readyForAgent: "ready-for-agent",
      readyForHuman: "ready-for-human",
      notReady: ["needs-triage", "needs-info", "wontfix"],
    });

    const custom = resolveLabelVocabulary({
      labelPrefix: "bot",
      labels: {
        run: "queue:go",
        readyForAgent: "ai-ready",
        "awaiting-human": "needs-review",
        notReady: "draft, hold",
      },
    });
    expect(custom).toEqual({
      run: "queue:go",
      implementing: "bot:implementing",
      reviewing: "bot:reviewing",
      awaitingHuman: "needs-review",
      fixing: "bot:fixing",
      blocked: "bot:blocked",
      readyForAgent: "ai-ready",
      readyForHuman: "ready-for-human",
      notReady: ["draft", "hold"],
    });
  });

  it("plans idempotent stage label transitions", () => {
    const vocab = resolveLabelVocabulary();

    const fresh = planStageLabelTransition(["ready-for-agent", "factory:run"], "implementing", vocab);
    expect(fresh).toEqual({
      changed: true,
      addedLabels: ["factory:implementing"],
      removedLabels: [],
      nextLabels: ["ready-for-agent", "factory:run", "factory:implementing"],
    });

    const idempotent = planStageLabelTransition(
      ["ready-for-agent", "factory:run", "factory:implementing"],
      "implementing",
      vocab,
    );
    expect(idempotent).toEqual({
      changed: false,
      addedLabels: [],
      removedLabels: [],
      nextLabels: ["ready-for-agent", "factory:run", "factory:implementing"],
    });

    const switchStage = planStageLabelTransition(
      ["ready-for-agent", "factory:run", "factory:implementing", "factory:blocked"],
      "reviewing",
      vocab,
    );
    expect(switchStage).toEqual({
      changed: true,
      addedLabels: ["factory:reviewing"],
      removedLabels: ["factory:implementing", "factory:blocked"],
      nextLabels: ["ready-for-agent", "factory:run", "factory:reviewing"],
    });

    const cleared = planStageLabelTransition(["ready-for-agent", "factory:run", "factory:blocked"], null, vocab);
    expect(cleared).toEqual({
      changed: true,
      addedLabels: [],
      removedLabels: ["factory:blocked"],
      nextLabels: ["ready-for-agent", "factory:run"],
    });
  });

  it("maps validated runner config into a queue policy", () => {
    const parsed = parseRunnerConfig({
      schemaVersion: 1,
      tracker: {
        type: "github-issues",
        ticketFilter: "child-only",
        labelPrefix: "runner",
        labels: { readyForAgent: "agent-go" },
      },
      stack: { mode: "github-native", maxStacks: 2, maxPullsPerStack: 4 },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const policy = queuePolicyFromConfig(parsed.config, {
      approval: { checkName: "runner/review", appSlug: "review-bot" },
    });
    expect(policy.ticketFilter).toBe("child-only");
    expect(policy.stackMode).toBe("github-native");
    expect(policy.maxStacks).toBe(2);
    expect(policy.maxPullsPerStack).toBe(4);
    expect(policy.labels.run).toBe("runner:run");
    expect(policy.labels.readyForAgent).toBe("agent-go");
    expect(policy.approval).toEqual({ checkName: "runner/review", appSlug: "review-bot", required: true });
  });
});

describe("filterTrustedComments", () => {
  it("keeps only non-bot OWNER/MEMBER/COLLABORATOR comments with non-empty bodies sorted oldest first", () => {
    const comments: TicketComment[] = [
      { author: "bot", authorIsBot: true, association: "MEMBER", body: "automated", createdAt: "2026-01-01T00:00:01Z" },
      { author: "stranger", authorIsBot: false, association: "NONE", body: "untrusted", createdAt: "2026-01-01T00:00:02Z" },
      { author: "alice", authorIsBot: false, association: "OWNER", body: "   ", createdAt: "2026-01-01T00:00:03Z" },
      { author: "bob", authorIsBot: false, association: "COLLABORATOR", body: "second", createdAt: "2026-01-01T00:00:05Z" },
      { author: "carol", authorIsBot: false, association: "MEMBER", body: "first", createdAt: "2026-01-01T00:00:04Z" },
    ];

    expect(filterTrustedComments(comments).map((c) => `${c.author}:${c.body}`)).toEqual([
      "carol:first",
      "bob:second",
    ]);
  });
});
