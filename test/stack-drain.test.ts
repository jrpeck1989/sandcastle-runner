import { describe, expect, it } from "vitest";
import { emptyRepairState } from "../src/core/repair-state.ts";
import {
  followUpInputs,
  followUpProblem,
  parseDeliveryEnding,
  parseCallerWorkflow,
  parseDrainCount,
  parsePlannedStackWork,
  recordDelivery,
  renderDrainSummary,
  stopAfterDelivery,
  type DrainDelivery,
  type PlannedStackWork,
} from "../src/core/stack-drain.ts";

const HEAD = "a".repeat(40);
const REPO = "example-org/example-repo";

describe("parseDrainCount", () => {
  it.each([[undefined, null], ["", null], [" ", null], ["0", 0], ["12", 12]])("reads %j as %j", (raw, count) => {
    expect(parseDrainCount(raw)).toEqual({ ok: true, count });
  });

  // Reading any of these as zero would restart the limit.
  it.each(["-1", "01", "1.5", "ten", "1000", "1 2"])("refuses %j", (raw) => {
    expect(parseDrainCount(raw).ok).toBe(false);
  });
});

describe("parseDeliveryEnding", () => {
  const settled = { settleResult: "success", stage: "awaiting-human", reason: "" };

  it("reads a delivered and a rejected ticket", () => {
    expect(parseDeliveryEnding(settled)).toBe("awaiting-human");
    expect(parseDeliveryEnding({ ...settled, stage: "blocked", reason: "not-approved" })).toBe("not-approved");
  });

  it.each([
    { settleResult: "failure" },
    { settleResult: "cancelled" },
    { settleResult: undefined },
    { stage: "" },
    { stage: "blocked", reason: "failed" },
    { stage: "blocked", reason: "cancelled" },
  ])("counts %j as a failure", (change) => {
    expect(parseDeliveryEnding({ ...settled, ...change })).toBe("failed");
  });
});

describe("followUpProblem", () => {
  const ok = { count: 1, limit: 2, live: true, drains: true };

  it("lets a run go on only below the limit, in live mode, with the drain on", () => {
    expect(followUpProblem(ok)).toBeNull();
    expect(followUpProblem({ ...ok, count: 2 })).toContain("the limit is 2");
    expect(followUpProblem({ ...ok, live: false })).toContain("live mode");
    expect(followUpProblem({ ...ok, drains: false })).toContain("is off now");
  });
});

describe("recordDelivery", () => {
  const work: PlannedStackWork = { reviewId: null, headSha: HEAD, maxFixCycles: 3, alreadyRun: 1 };
  const start = { ...emptyRepairState(REPO, "7"), ordinaryFixCycles: 1, needsReview: true };
  const ended = (change: Partial<DrainDelivery>): DrainDelivery => ({ ended: "failed", fixCyclesRun: 1, checksPassed: false, ...change });

  it("resets the ordinary budget only after an approval", () => {
    expect(recordDelivery(start, work, ended({ ended: "awaiting-human" }))).toMatchObject({ ordinaryFixCycles: 0, needsReview: false, parked: null });
  });

  it("charges a rejected change only the fixes it started, so a run with fewer rounds than the budget leaves the rest", () => {
    const wide = { ...work, maxFixCycles: 5, alreadyRun: 1 };
    expect(recordDelivery(start, wide, ended({ ended: "not-approved", fixCyclesRun: 3 })).ordinaryFixCycles).toBe(4);
    expect(recordDelivery(start, work, ended({ ended: "not-approved", fixCyclesRun: 2 }))).toMatchObject({
      ordinaryFixCycles: 3,
      parked: { headSha: HEAD, codes: ["review-exhausted"] },
    });
  });

  it("charges a failed run what it started, everything when that is unknown, and never more than was left", () => {
    expect(recordDelivery(start, work, ended({})).ordinaryFixCycles).toBe(2);
    expect(recordDelivery(start, work, ended({ fixCyclesRun: null })).ordinaryFixCycles).toBe(3);
    expect(recordDelivery(start, work, ended({ fixCyclesRun: 9 })).ordinaryFixCycles).toBe(3);
  });

  it("records the same result once when the job is run again", () => {
    const once = recordDelivery(start, work, ended({}));
    expect(recordDelivery(once, work, ended({}))).toEqual(once);
  });

  it("keeps a change request's budget apart from the ticket's own", () => {
    const state = recordDelivery(start, { ...work, reviewId: 501, alreadyRun: 0, maxFixCycles: 2 }, ended({ ended: "not-approved", fixCyclesRun: 2 }));
    expect(state.ordinaryFixCycles).toBe(1);
    expect(state.parked).toMatchObject({ reviewId: 501, codes: ["change-request-exhausted"] });
  });
});

describe("stopAfterDelivery", () => {
  it.each([
    [{ delivery: "awaiting-human" as const, explicitTicket: false, followUp: true }, null],
    [{ delivery: "not-approved" as const, explicitTicket: false, followUp: false }, null],
    [{ delivery: null, explicitTicket: false, followUp: false }, null],
    [{ delivery: null, explicitTicket: false, followUp: true }, "nothing-started"],
    [{ delivery: "failed" as const, explicitTicket: false, followUp: false }, "delivery-failed"],
    [{ delivery: "awaiting-human" as const, explicitTicket: true, followUp: false }, "explicit-ticket"],
  ])("%j -> %j", (input, stop) => {
    expect(stopAfterDelivery(input)?.stop ?? null).toBe(stop);
  });
});

describe("parseCallerWorkflow", () => {
  const ref = `${REPO}/.github/workflows/sandcastle.yml@refs/heads/main`;

  it("names the calling workflow on the default branch", () => {
    expect(parseCallerWorkflow(ref, REPO, "main")).toEqual({ ok: true, file: "sandcastle.yml", ref: "main" });
  });

  it.each([
    undefined,
    "",
    ref.replace("main", "feature"),
    ref.replace("example-org/", "other-org/"),
    ref.replace("sandcastle.yml", "../sandcastle.yml"),
    ref.replace("sandcastle.yml", "sandcastle.txt"),
  ])("refuses %j", (value) => {
    expect(parseCallerWorkflow(value, REPO, "main").ok).toBe(false);
  });
});

describe("followUpInputs", () => {
  it("keeps the caller's own inputs and replaces the count", () => {
    expect(followUpInputs({ mode: "live", team: "web", debug: true, "drain-count": "1" }, 2)).toEqual({
      mode: "live",
      team: "web",
      debug: "true",
      "drain-count": "2",
    });
  });

  it("asks for live mode when a schedule started the drain", () => {
    expect(followUpInputs(null, 1)).toEqual({ mode: "live", "drain-count": "1" });
  });
});

describe("parsePlannedStackWork", () => {
  const work = { reviewId: null, headSha: HEAD, maxFixCycles: 3, alreadyRun: 0 };

  it("accepts what Plan & Claim writes and nothing looser", () => {
    expect(parsePlannedStackWork(work)).toEqual(work);
    for (const bad of [null, { ...work, headSha: "main" }, { ...work, reviewId: 0 }, { ...work, maxFixCycles: -1 }, { ...work, alreadyRun: "0" }]) {
      expect(parsePlannedStackWork(bad)).toBeNull();
    }
  });
});

describe("renderDrainSummary", () => {
  it("lists what moved and why it stopped, without secrets or mentions", () => {
    const text = renderDrainSummary({
      restacks: [
        { ticketId: "1", pull: 4, branch: "factory/issue-1", status: "restacked", base: { branch: "main", sha: HEAD }, oldTip: HEAD, tip: HEAD, recoveryBranch: "r" },
        { ticketId: "2", pull: 5, branch: "factory/issue-2", status: "conflict", tip: HEAD, detail: "conflict in a.txt, ask @someone" },
      ],
      parked: [],
      refused: new Map([["3", "the parent issue is empty"]]),
      next: null,
      stop: { stop: "host-fault", detail: "push failed with dummy-secret-value" },
      secrets: ["dummy-secret-value"],
    });
    expect(text).toContain("PR #4 was restacked onto `main`");
    expect(text).toContain("PR #5 could not be restacked: conflict in a.txt");
    expect(text).toContain("Ticket 3 was passed over: the parent issue is empty");
    expect(text).toContain("**Stopped** (host-fault)");
    expect(text).not.toContain("dummy-secret-value");
    expect(text).not.toMatch(/(^|\s)@someone/);
  });
});
