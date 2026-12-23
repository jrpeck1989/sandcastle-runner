/**
 * Reusable `IssueTracker` adapter contract test suite.
 *
 * Any `IssueTracker` implementation (`github-issues`, `linear`, `local-markdown`)
 * can execute this suite against its HTTP or filesystem double to prove:
 * - eligibility ladders and `leaf` vs `child-only` filtering
 * - configurable label vocabularies
 * - dependency ordering, cycle detection, and direction mismatch detection
 * - stack ordering, base-branch resolution, and stack limits
 * - trusted comment and parent spec retrieval
 * - idempotent stage transitions and handover comment posting
 * - zero remote mutations during read-only queue preview
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_QUEUE_POLICY,
  filterTrustedComments,
  resolveLabelVocabulary,
  type IssueTracker,
  type QueuePolicy,
} from "../../src/core/issue-tracker.ts";
import { previewQueue } from "../../src/core/queue-preview.ts";

export interface ContractTicketSeed {
  readonly id: string;
  readonly title: string;
  readonly body?: string;
  readonly state?: "open" | "closed";
  readonly labels: readonly string[];
  readonly parentId?: string | null;
  readonly subIssueCount?: number;
  readonly blockedBy?: readonly string[];
  /** Optional asymmetric blocking override for trackers that check both directions. */
  readonly blockingOverride?: readonly string[];
  readonly comments?: readonly {
    readonly author: string;
    readonly authorIsBot?: boolean;
    readonly association?: string;
    readonly body: string;
    readonly createdAt?: string;
  }[];
}

export interface ContractPullSeed {
  readonly number: number;
  readonly ticketId: string;
  readonly headSha: string;
  readonly baseRef?: string;
  readonly baseSha?: string;
  readonly createdAt: string;
  readonly approved?: boolean;
}

export interface ContractScenarioSeed {
  readonly tickets: readonly ContractTicketSeed[];
  readonly pulls?: readonly ContractPullSeed[];
  readonly policy?: Partial<QueuePolicy>;
}

export interface ContractHarnessInstance {
  readonly tracker: IssueTracker;
  readonly mutationCount: () => number;
  readonly attachmentCount?: (ticketId: string) => number;
  readonly defaultBranchName: string;
  readonly defaultBranchSha: string;
}

export interface IssueTrackerContractFactory {
  readonly supportsDirectionMismatch: boolean;
  readonly supportsPullStacks: boolean;
  readonly supportsPullRequestLinks: boolean;
  readonly supportsMarkDone: boolean;
  readonly setup: (seed: ContractScenarioSeed) => ContractHarnessInstance;
}

const REVIEW_APP = "contract-reviewer";
const REVIEW_CHECK = "factory/independent-review";

export const runIssueTrackerContractTests = (
  adapterName: string,
  factory: IssueTrackerContractFactory,
): void => {
  describe(`${adapterName} IssueTracker contract`, () => {
    it("evaluates the eligibility ladder and leaf vs child-only filtering with zero mutations", async () => {
      const baseTickets: ContractTicketSeed[] = [
        { id: "1", title: "Parent Spec", body: "Spec constraints", labels: [], subIssueCount: 3 },
        { id: "2", title: "Closed Work", state: "closed", parentId: "1", labels: ["ready-for-agent", "factory:run"] },
        { id: "3", title: "Human Work", parentId: "1", labels: ["ready-for-human", "factory:run"] },
        { id: "4", title: "Needs Triage", parentId: "1", labels: ["needs-triage", "ready-for-agent", "factory:run"] },
        { id: "5", title: "Blocked Work", parentId: "1", labels: ["ready-for-agent", "factory:run", "factory:blocked"] },
        { id: "6", title: "Unqueued Work", parentId: "1", labels: ["ready-for-agent"] },
        { id: "7", title: "Standalone Leaf", parentId: null, labels: ["ready-for-agent", "factory:run"] },
        { id: "8", title: "Child Task", parentId: "1", labels: ["ready-for-agent", "factory:run"] },
      ];

      const childOnly = factory.setup({
        tickets: baseTickets,
        policy: { ticketFilter: "child-only", stackMode: "branch" },
      });
      const childPreview = previewQueue(await childOnly.tracker.readQueueSnapshot());
      expect(childOnly.mutationCount()).toBe(0);
      expect(childPreview.order.find((e) => e.id === "2")?.verdict).toMatchObject({ kind: "skip", code: "complete" });
      expect(childPreview.order.find((e) => e.id === "3")?.verdict).toMatchObject({ kind: "skip", code: "human-only" });
      expect(childPreview.order.find((e) => e.id === "4")?.verdict).toMatchObject({ kind: "skip", code: "not-ready" });
      expect(childPreview.order.find((e) => e.id === "5")?.verdict).toMatchObject({ kind: "skip", code: "factory-blocked" });
      expect(childPreview.order.find((e) => e.id === "7")?.verdict).toMatchObject({ kind: "skip", code: "not-a-child" });
      expect(childPreview.next?.id).toBe("8");
      expect(childPreview.next?.action).toEqual({
        kind: "start",
        base: { branch: childOnly.defaultBranchName, sha: childOnly.defaultBranchSha, stack: null },
      });

      const leafMode = factory.setup({
        tickets: baseTickets,
        policy: { ticketFilter: "leaf", stackMode: "branch" },
      });
      const leafPreview = previewQueue(await leafMode.tracker.readQueueSnapshot());
      expect(leafMode.mutationCount()).toBe(0);
      expect(leafPreview.next?.id).toBe("7");
    });

    it("supports configurable label vocabularies end to end", async () => {
      const labels = resolveLabelVocabulary({
        labelPrefix: "auto",
        labels: { readyForAgent: "bot-ready", readyForHuman: "manual-only" },
      });
      const instance = factory.setup({
        tickets: [
          { id: "10", title: "Human Ticket", labels: ["manual-only", "auto:run"] },
          { id: "11", title: "Agent Ticket", labels: ["bot-ready", "auto:run"] },
        ],
        policy: { ticketFilter: "leaf", stackMode: "branch", labels },
      });

      const preview = previewQueue(await instance.tracker.readQueueSnapshot());
      expect(instance.mutationCount()).toBe(0);
      expect(preview.order.find((e) => e.id === "10")?.verdict).toMatchObject({ kind: "skip", code: "human-only" });
      expect(preview.next?.id).toBe("11");

      const transitioned = await instance.tracker.setStage("11", "implementing");
      expect(transitioned.changed).toBe(true);
      expect(transitioned.addedLabels).toEqual(["auto:implementing"]);
    });

    it("orders blockers before dependants and flags dependency cycles", async () => {
      const instance = factory.setup({
        tickets: [
          { id: "20", title: "Cycle A", labels: ["ready-for-agent", "factory:run"], blockedBy: ["21"] },
          { id: "21", title: "Cycle B", labels: ["ready-for-agent", "factory:run"], blockedBy: ["20"] },
          { id: "22", title: "Dependant", labels: ["ready-for-agent", "factory:run"], blockedBy: ["23"] },
          { id: "23", title: "Blocker", labels: ["ready-for-agent", "factory:run"] },
        ],
        policy: { ticketFilter: "leaf", stackMode: "branch" },
      });

      const preview = previewQueue(await instance.tracker.readQueueSnapshot());
      expect(instance.mutationCount()).toBe(0);
      expect(preview.cycles).toEqual([["20", "21"]]);
      expect(preview.order.find((e) => e.id === "20")?.verdict).toMatchObject({ kind: "skip", code: "cycle" });
      expect(preview.order.find((e) => e.id === "21")?.verdict).toMatchObject({ kind: "skip", code: "cycle" });
      const idx23 = preview.order.findIndex((e) => e.id === "23");
      const idx22 = preview.order.findIndex((e) => e.id === "22");
      expect(idx23).toBeGreaterThanOrEqual(0);
      expect(idx22).toBeGreaterThan(idx23);
      expect(preview.next?.id).toBe("23");
    });

    if (factory.supportsDirectionMismatch) {
      it("detects dependency direction mismatches between blockedBy and blocking", async () => {
        const instance = factory.setup({
          tickets: [
            { id: "30", title: "Asymmetric Dependant", labels: ["ready-for-agent", "factory:run"], blockedBy: ["31"] },
            { id: "31", title: "Asymmetric Blocker", labels: ["ready-for-agent", "factory:run"], blockingOverride: [] },
          ],
          policy: { ticketFilter: "leaf", stackMode: "branch" },
        });

        const preview = previewQueue(await instance.tracker.readQueueSnapshot());
        expect(instance.mutationCount()).toBe(0);
        expect(preview.order.find((e) => e.id === "30")?.verdict).toMatchObject({
          kind: "skip",
          code: "dependencies-unknown",
        });
      });
    }

    if (factory.supportsPullStacks) {
      it("prefers extending the oldest eligible stack over starting a new stack and enforces stack limits", async () => {
        const olderSha = "11110001".padEnd(40, "a");
        const newerSha = "22220001".padEnd(40, "b");
        const instance = factory.setup({
          tickets: [
            { id: "40", title: "Older Base", labels: ["ready-for-agent", "factory:run", "factory:awaiting-human"] },
            { id: "41", title: "Newer Base", labels: ["ready-for-agent", "factory:run", "factory:awaiting-human"] },
            { id: "42", title: "Extends Newer", labels: ["ready-for-agent", "factory:run"], blockedBy: ["41"] },
            { id: "43", title: "Extends Older", labels: ["ready-for-agent", "factory:run"], blockedBy: ["40"] },
            { id: "44", title: "New Stack Candidate", labels: ["ready-for-agent", "factory:run"] },
          ],
          pulls: [
            { number: 101, ticketId: "40", headSha: olderSha, createdAt: "2026-12-01T00:00:01Z", approved: true },
            { number: 102, ticketId: "41", headSha: newerSha, createdAt: "2026-12-01T00:00:05Z", approved: true },
          ],
          policy: {
            ticketFilter: "leaf",
            stackMode: "branch",
            maxStacks: 2,
            maxPullsPerStack: 3,
            approval: { checkName: REVIEW_CHECK, appSlug: REVIEW_APP, required: true },
          },
        });

        const preview = previewQueue(await instance.tracker.readQueueSnapshot());
        expect(instance.mutationCount()).toBe(0);
        // Extending older stack (PR #101 -> ticket #43) beats extending newer stack (#42).
        expect(preview.next?.id).toBe("43");
        expect(preview.next?.action).toEqual({
          kind: "start",
          base: { branch: "factory/issue-40", sha: olderSha, stack: "PR #101" },
        });
        // New stack candidate (#44) is skipped due to maxStacks = 2.
        expect(preview.order.find((e) => e.id === "44")?.verdict).toMatchObject({ kind: "skip", code: "limit" });
      });
    }

    it("retrieves parent specs and trusted comments while supporting idempotent stage updates and handovers", async () => {
      const instance = factory.setup({
        tickets: [
          { id: "1", title: "Epic Spec", body: "Keep core pure.", labels: [], subIssueCount: 1 },
          {
            id: "50",
            title: "Implement Feature",
            parentId: "1",
            labels: ["ready-for-agent", "factory:run"],
            comments: [
              { author: "bot", authorIsBot: true, association: "NONE", body: "Bot note", createdAt: "2026-12-01T00:00:01Z" },
              { author: "outsider", authorIsBot: false, association: "NONE", body: "Random comment", createdAt: "2026-12-01T00:00:02Z" },
              { author: "maintainer", authorIsBot: false, association: "MEMBER", body: "Use strict mode", createdAt: "2026-12-01T00:00:03Z" },
            ],
          },
        ],
        policy: { ...DEFAULT_QUEUE_POLICY, ticketFilter: "child-only" },
      });

      const parent = await instance.tracker.readParentSpec("1");
      expect(parent).toMatchObject({ id: "1", title: "Epic Spec", body: "Keep core pure." });
      expect(await instance.tracker.readParentSpec("9999")).toBeNull();

      const trusted = filterTrustedComments(await instance.tracker.readComments("50"));
      expect(trusted.map((c) => `${c.author}:${c.body}`)).toEqual(["maintainer:Use strict mode"]);
      expect(instance.mutationCount()).toBe(0);

      const claimed = await instance.tracker.setStage("50", "implementing");
      expect(claimed.changed).toBe(true);
      const countAfterClaim = instance.mutationCount();
      expect(countAfterClaim).toBeGreaterThan(0);

      // Repeating the same stage must be an idempotent no-op with zero extra writes.
      const repeated = await instance.tracker.setStage("50", "implementing");
      expect(repeated.changed).toBe(false);
      expect(instance.mutationCount()).toBe(countAfterClaim);

      // Switching stage replaces the old stage label.
      const blocked = await instance.tracker.setStage("50", "blocked");
      expect(blocked.changed).toBe(true);
      expect(blocked.removedLabels).toContain("factory:implementing");
      expect(blocked.addedLabels).toContain("factory:blocked");

      // Clearing stage removes all stage labels.
      const cleared = await instance.tracker.setStage("50", null);
      expect(cleared.changed).toBe(true);
      expect(cleared.removedLabels).toContain("factory:blocked");

      // Handover comment is persisted and readable.
      const posted = await instance.tracker.postHandover("50", "Handover summary for human review.");
      expect(posted.ticketId).toBe("50");
      const allComments = await instance.tracker.readComments("50");
      expect(allComments.some((c) => c.body === "Handover summary for human review.")).toBe(true);

      // Linking a pull request is idempotent (or a zero-mutation no-op) and posts zero comments.
      const commentsBeforeLink = allComments.length;
      const mutationsBeforeLink = instance.mutationCount();
      const prUrl = "https://github.com/example-org/example-repo/pull/41";
      const firstLink = await instance.tracker.linkPullRequest("50", { url: prUrl, title: "PR #41" });
      const secondLink = await instance.tracker.linkPullRequest("50", { url: prUrl, title: "PR #41" });
      expect(firstLink.ticketId).toBe("50");
      expect(firstLink.linked).toBe(factory.supportsPullRequestLinks);
      expect(secondLink.linked).toBe(factory.supportsPullRequestLinks);
      if (factory.supportsPullRequestLinks) {
        expect(firstLink.attachmentId).toBeDefined();
        expect(secondLink.attachmentId).toBe(firstLink.attachmentId);
        if (instance.attachmentCount !== undefined) {
          expect(instance.attachmentCount("50")).toBe(1);
        }
      } else {
        expect(instance.mutationCount()).toBe(mutationsBeforeLink);
      }
      expect(await instance.tracker.readComments("50")).toHaveLength(commentsBeforeLink);
    });

    it("handles markDone atomically and idempotently (or as a zero-mutation no-op) while preserving done protection", async () => {
      const instance = factory.setup({
        tickets: [
          {
            id: "60",
            title: "Completed Work",
            labels: ["ready-for-agent", "factory:run", "factory:awaiting-human", "backend"],
          },
        ],
        policy: { ...DEFAULT_QUEUE_POLICY, ticketFilter: "leaf", stackMode: "branch" },
      });

      const mutationsBefore = instance.mutationCount();
      const first = await instance.tracker.markDone("60");
      expect(first.ticketId).toBe("60");
      expect(first.changed).toBe(factory.supportsMarkDone);

      if (factory.supportsMarkDone) {
        expect(first.addedLabels).toEqual(["factory:done"]);
        expect(first.removedLabels).toEqual(["factory:run", "factory:awaiting-human"]);

        // Repeat call is a zero-mutation idempotent no-op.
        const afterFirst = instance.mutationCount();
        expect(afterFirst).toBeGreaterThan(mutationsBefore);
        const second = await instance.tracker.markDone("60");
        expect(second).toEqual({ ticketId: "60", changed: false, addedLabels: [], removedLabels: [] });
        expect(instance.mutationCount()).toBe(afterFirst);

        // Reconciled ticket is closed with zero leftover-label reconciliation warnings in preview.
        const preview = previewQueue(await instance.tracker.readQueueSnapshot());
        expect(preview.reconciliation).toEqual([]);
        expect(preview.order.find((entry) => entry.id === "60")).toBeUndefined();

        // Fail-closed done-label protection holds after markDone.
        await expect(instance.tracker.setStage("60", "implementing")).rejects.toThrow(/done/i);
      } else {
        expect(first.addedLabels).toEqual([]);
        expect(first.removedLabels).toEqual([]);
        expect(instance.mutationCount()).toBe(mutationsBefore);
      }
    });
  });
};
