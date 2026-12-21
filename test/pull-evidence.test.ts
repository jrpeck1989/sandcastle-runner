import { describe, expect, it } from "vitest";
import {
  assessPullReadiness,
  branchForTicket,
  buildStacks,
  loaded,
  missing,
  ticketIdOfBranch,
  type ApprovalConfig,
  type NativeStack,
  type PullRequestRecord,
} from "../src/core/pull-evidence.ts";

const MAIN_SHA = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
const APP = "review-app";
const APPROVAL: ApprovalConfig = { checkName: "factory/independent-review", appSlug: APP, required: true };

const makePull = (number: number, ticketId: string, overrides: Partial<PullRequestRecord> = {}): PullRequestRecord => {
  const headSha = `${String(number).padStart(4, "0")}0001`.padEnd(40, "f");
  const base: PullRequestRecord = {
    number,
    state: "open",
    merged: false,
    draft: false,
    headRef: branchForTicket(ticketId),
    headSha,
    headRepo: "example-org/example-repo",
    baseRef: "main",
    baseSha: MAIN_SHA,
    createdAt: `2026-12-01T00:00:${String(number).padStart(2, "0")}Z`,
    author: "runner[bot]",
    stack: null,
    checkRuns: loaded([]),
    statuses: loaded({ state: "pending", total: 0 }),
    reviews: loaded([]),
  };
  const merged = { ...base, ...overrides };
  return {
    ...merged,
    checkRuns:
      overrides.checkRuns ??
      loaded([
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
          name: APPROVAL.checkName,
          appSlug: APP,
          externalId: `pr-${number}:${merged.baseSha}`,
          headSha: merged.headSha,
          status: "completed",
          conclusion: "success",
        },
      ]),
  };
};

describe("branch naming", () => {
  it("round-trips numeric and prefixed ticket IDs using configurable branch prefixes", () => {
    expect(branchForTicket("42")).toBe("factory/issue-42");
    expect(ticketIdOfBranch("factory/issue-42")).toBe("42");
    expect(branchForTicket("PROJ-12", "runner/ticket-")).toBe("runner/ticket-PROJ-12");
    expect(ticketIdOfBranch("runner/ticket-PROJ-12", "runner/ticket-")).toBe("PROJ-12");
    expect(ticketIdOfBranch("feature/other")).toBeNull();
  });
});

describe("assessPullReadiness", () => {
  it("requires trusted approval bound to PR number and baseSha when approval is required", () => {
    const ready = makePull(10, "1");
    expect(assessPullReadiness(ready, APPROVAL)).toEqual({ kind: "ready" });

    const staleBase = makePull(11, "2", {
      checkRuns: loaded([
        {
          id: 1,
          name: "CI",
          appSlug: "github-actions",
          externalId: null,
          headSha: "00110001".padEnd(40, "f"),
          status: "completed",
          conclusion: "success",
        },
        {
          id: 2,
          name: APPROVAL.checkName,
          appSlug: APP,
          externalId: `pr-11:${"0".repeat(40)}`,
          headSha: "00110001".padEnd(40, "f"),
          status: "completed",
          conclusion: "success",
        },
      ]),
    });
    expect(assessPullReadiness(staleBase, APPROVAL).kind).toBe("pending");

    const noAppConfigured = assessPullReadiness(ready, { ...APPROVAL, appSlug: null });
    expect(noAppConfigured.kind).toBe("unknown");
    if (noAppConfigured.kind === "unknown") {
      expect(noAppConfigured.detail).toContain("--review-app / SANDCASTLE_REVIEW_APP");
    }

    const customHint = assessPullReadiness(ready, {
      ...APPROVAL,
      appSlug: null,
      missingAppHint: "set the review-app input in your delivery workflow",
    });
    expect(customHint).toEqual({
      kind: "unknown",
      detail:
        "independent approval cannot be verified because no review App is configured (set the review-app input in your delivery workflow)",
    });

    const lightweight = assessPullReadiness(ready, { checkName: APPROVAL.checkName, appSlug: null, required: false });
    expect(lightweight).toEqual({ kind: "ready" });
  });

  it("prioritizes human CHANGES_REQUESTED on headSha over check results", () => {
    const pr = makePull(12, "3");
    const withChangeRequest = makePull(12, "3", {
      reviews: loaded([
        {
          id: 1,
          state: "CHANGES_REQUESTED",
          commitId: pr.headSha,
          author: "maintainer",
          authorIsBot: false,
          association: "MEMBER",
        },
      ]),
    });
    expect(assessPullReadiness(withChangeRequest, APPROVAL).kind).toBe("change-request");
  });
});

describe("buildStacks", () => {
  it("infers linear branch-based stacks without native GitHub Stacks API in branch mode", () => {
    const pr1 = makePull(20, "1");
    const pr2 = makePull(21, "2", { baseRef: pr1.headRef, baseSha: pr1.headSha });
    const all = new Map([
      [pr1.number, pr1],
      [pr2.number, pr2],
    ]);

    const model = buildStacks([pr1, pr2], missing("HTTP 404"), "main", all, "branch");
    expect(model.stacks).toHaveLength(1);
    expect(model.stacks[0]).toMatchObject({
      label: "PR #20",
      layers: [20, 21],
      broken: null,
      unverified: null,
    });
    expect(model.stackOf.get(21)?.layers).toEqual([20, 21]);
  });

  it("verifies native GitHub stacks in github-native mode", () => {
    const pr1 = makePull(30, "1", { stack: { number: 7, position: 1, size: 2 } });
    const pr2 = makePull(31, "2", {
      baseRef: pr1.headRef,
      baseSha: pr1.headSha,
      stack: { number: 7, position: 2, size: 2 },
    });
    const native: NativeStack = {
      number: 7,
      baseRef: "main",
      createdAt: "2026-12-01T00:00:00Z",
      pulls: [
        { number: 30, state: "open", merged: false, headRef: pr1.headRef, headSha: pr1.headSha },
        { number: 31, state: "open", merged: false, headRef: pr2.headRef, headSha: pr2.headSha },
      ],
    };
    const all = new Map([
      [pr1.number, pr1],
      [pr2.number, pr2],
    ]);

    const model = buildStacks([pr1, pr2], loaded([native]), "main", all, "github-native");
    expect(model.stacks).toHaveLength(1);
    expect(model.stacks[0]).toMatchObject({
      label: "stack #7",
      native: 7,
      layers: [30, 31],
      broken: null,
      unverified: null,
    });
  });
});
