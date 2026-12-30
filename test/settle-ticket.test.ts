import { describe, expect, it } from "vitest";
import { ENGINEER_FAILURE_KINDS, explainEngineerFailure } from "../src/core/engineer-failure.ts";
import { resolveLabelVocabulary } from "../src/core/issue-tracker.ts";
import { decideSettlement, fixCyclesStarted, parseSettleJobs, renderSettleHandover, type SettleJobs } from "../src/core/settle-ticket.ts";

const PR_URL = "https://github.com/example-org/example-repo/pull/41";
const RUN_URL = "https://github.com/example-org/example-repo/actions/runs/99/attempts/1";

/** The `toJSON(needs)` value of a single-provider run, before any override. */
const jobs = (overrides: Record<string, unknown> = {}): SettleJobs => {
  const parsed = parseSettleJobs(
    JSON.stringify({
      "plan-claim": { result: "success", outputs: { should_run: "true", ticket_id: "7" } },
      "engineer-claude": { result: "success", outputs: { approved: "true" } },
      "engineer-codex": { result: "skipped", outputs: {} },
      publish: { result: "success", outputs: { published: "true", pr_number: "41", pr_url: PR_URL } },
      report: { result: "success", outputs: {} },
      ...overrides,
    }),
  );
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.jobs;
};

const SKIPPED = { result: "skipped", outputs: {} };

describe("decideSettlement", () => {
  it("hands the ticket to a human only after Publish and Report both succeeded", () => {
    expect(decideSettlement(jobs())).toEqual({ stage: "awaiting-human", prUrl: PR_URL });
  });

  it("blocks and names the Engineer job that failed", () => {
    const decided = decideSettlement(jobs({ "engineer-claude": { result: "failure", outputs: {} }, publish: SKIPPED, report: SKIPPED }));
    expect(decided).toEqual({ stage: "blocked", stoppedAt: "Engineer", reason: "failed", jobs: ["engineer-claude"] });
  });

  it("blocks a cancelled run, whichever stage was cancelled", () => {
    const cancelled = { result: "cancelled", outputs: {} };
    expect(decideSettlement(jobs({ "engineer-claude": cancelled, publish: SKIPPED, report: SKIPPED }))).toMatchObject({
      stage: "blocked",
      stoppedAt: "Engineer",
      reason: "cancelled",
    });
    expect(decideSettlement(jobs({ publish: cancelled, report: SKIPPED }))).toMatchObject({
      stage: "blocked",
      stoppedAt: "Publish",
      reason: "cancelled",
    });
    expect(decideSettlement(jobs({ report: cancelled }))).toMatchObject({
      stage: "blocked",
      stoppedAt: "Report",
      reason: "cancelled",
      prUrl: PR_URL,
    });
  });

  it("does not list jobs after a cancel, because GitHub marks every waiting job as cancelled too", () => {
    const cancelled = { result: "cancelled", outputs: {} };
    const decided = decideSettlement(
      jobs({
        "engineer-claude": SKIPPED,
        "engineer-implement-claude": cancelled,
        "engineer-review-codex": cancelled,
        "engineer-review-opencode": cancelled,
        publish: cancelled,
        report: cancelled,
      }),
    );
    expect(decided).toEqual({ stage: "blocked", stoppedAt: "Engineer", reason: "cancelled", jobs: [] });
    if (decided.stage !== "blocked") return;
    const body = renderSettleHandover(decided, { displayId: "#5", labels: resolveLabelVocabulary(), secrets: [] });
    expect(body).toContain("The **Engineer** stage was cancelled. Nothing was published.");
    expect(body).not.toContain("engineer-review");
  });

  it("blocks an unapproved provider-separated run even though no job failed", () => {
    const decided = decideSettlement(
      jobs({
        "engineer-claude": SKIPPED,
        "engineer-implement-claude": { result: "success", outputs: {} },
        "engineer-review-codex": { result: "success", outputs: { approved: "false", needs_fix: "true" } },
        "engineer-fix-claude": { result: "success", outputs: {} },
        "engineer-rereview-codex": { result: "success", outputs: { approved: "false" } },
        publish: SKIPPED,
        report: SKIPPED,
      }),
    );
    expect(decided).toEqual({ stage: "blocked", stoppedAt: "Engineer", reason: "not-approved", jobs: [] });
  });

  it("blocks when Publish failed, or finished without publishing", () => {
    const failed = { result: "failure", outputs: {} };
    expect(decideSettlement(jobs({ publish: failed, report: SKIPPED }))).toEqual({
      stage: "blocked",
      stoppedAt: "Publish",
      reason: "failed",
      jobs: ["publish"],
    });
    const unpublished = { result: "success", outputs: { published: "false", pr_number: "", pr_url: "" } };
    expect(decideSettlement(jobs({ publish: unpublished, report: SKIPPED }))).toMatchObject({
      stage: "blocked",
      stoppedAt: "Publish",
      reason: "failed",
    });
  });

  it("keeps the pull request link when Publish failed after opening it", () => {
    const late = { result: "failure", outputs: { published: "true", pr_url: PR_URL } };
    expect(decideSettlement(jobs({ publish: late, report: SKIPPED }))).toMatchObject({ stoppedAt: "Publish", prUrl: PR_URL });
  });

  it("blocks with the pull request link when the PR was published but Report failed or never ran", () => {
    expect(decideSettlement(jobs({ report: { result: "failure", outputs: {} } }))).toEqual({
      stage: "blocked",
      stoppedAt: "Report",
      reason: "failed",
      jobs: ["report"],
      prUrl: PR_URL,
    });
    expect(decideSettlement(jobs({ report: SKIPPED }))).toMatchObject({ stage: "blocked", stoppedAt: "Report", reason: "failed" });
  });

  it("blocks when Plan & Claim failed after it claimed the ticket", () => {
    const decided = decideSettlement(
      jobs({
        "plan-claim": { result: "failure", outputs: { should_run: "true", ticket_id: "7" } },
        "engineer-claude": SKIPPED,
        publish: SKIPPED,
        report: SKIPPED,
      }),
    );
    expect(decided).toEqual({ stage: "blocked", stoppedAt: "Plan & Claim", reason: "failed", jobs: ["plan-claim"] });
  });
});

describe("parseSettleJobs", () => {
  it("refuses malformed JSON, unknown results, and a missing trusted job", () => {
    expect(parseSettleJobs("{").ok).toBe(false);
    expect(parseSettleJobs("[]").ok).toBe(false);
    expect(parseSettleJobs(JSON.stringify({ publish: { result: "success" }, report: { result: "success" } })).ok).toBe(false);
    expect(
      parseSettleJobs(
        JSON.stringify({ "plan-claim": { result: "success" }, publish: { result: "fine" }, report: { result: "success" } }),
      ).ok,
    ).toBe(false);
  });

  it("drops a pull request link that is not a plain https link to a pull request", () => {
    const decided = decideSettlement(
      jobs({ publish: { result: "failure", outputs: { pr_url: "https://example.com/pull/1) @everyone" } }, report: SKIPPED }),
    );
    expect(decided).not.toHaveProperty("prUrl");
  });
});

describe("renderSettleHandover", () => {
  const labels = resolveLabelVocabulary();
  const render = (overrides: Record<string, unknown>, labelError?: string): string => {
    const decided = decideSettlement(jobs(overrides));
    if (decided.stage !== "blocked") throw new Error("expected a blocked settlement");
    return renderSettleHandover(decided, {
      displayId: "#7",
      labels,
      secrets: ["dummy-secret-value"],
      runUrl: RUN_URL,
      ...(labelError === undefined ? {} : { labelError }),
    });
  };
  const failure = { result: "failure", outputs: {} };

  it("says which stage stopped, links the run, and says how to hand the ticket back", () => {
    const body = render({ "engineer-claude": failure, publish: SKIPPED, report: SKIPPED });
    expect(body).toContain("#7 is blocked");
    expect(body).toContain("labelled this ticket `factory:blocked`");
    expect(body).toContain("**Engineer** stage failed");
    expect(body).toContain("`engineer-claude`");
    expect(body).toContain("remove `factory:blocked`");
    expect(body).toContain(`Run: ${RUN_URL}`);
  });

  it("does not suggest re-running failed jobs when nothing failed", () => {
    const body = render({ publish: SKIPPED, report: SKIPPED });
    expect(body).toContain("did not approve");
    expect(body).not.toContain("Re-run failed jobs");
    expect(body).toContain("remove `factory:blocked`");
  });

  it("links the open pull request and asks for a re-run when only Report failed", () => {
    const body = render({ report: failure });
    expect(body).toContain(PR_URL);
    expect(body).toContain("**Report** stage failed");
    expect(body).toContain("Re-run failed jobs");
    expect(body).toContain("`factory:awaiting-human`");
  });

  it("asks for the label by hand when it could not be set, without leaking secrets", () => {
    const body = render({ publish: failure, report: SKIPPED }, "HTTP 500 dummy-secret-value");
    expect(body).toContain("could **not** label");
    expect(body).not.toContain("dummy-secret-value");
  });

  it("never uses a keyword that would close the ticket", () => {
    for (const overrides of [{ report: failure }, { publish: failure, report: SKIPPED }, { publish: SKIPPED, report: SKIPPED }]) {
      expect(render(overrides)).not.toMatch(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:#|https?:)/i);
    }
  });
});

describe("failure_kind of a failed Engineer job", () => {
  const settle = (engineers: Record<string, unknown>) => {
    const settlement = decideSettlement(jobs({ "engineer-claude": SKIPPED, publish: SKIPPED, report: SKIPPED, ...engineers }));
    if (settlement.stage !== "blocked") throw new Error("expected a blocked settlement");
    const body = renderSettleHandover(settlement, { displayId: "#7", labels: resolveLabelVocabulary(), secrets: [] });
    return { settlement, body };
  };
  const failedWith = (failure_kind?: unknown) => ({ result: "failure", outputs: failure_kind === undefined ? {} : { failure_kind } });
  const JOB = "engineer-implement-antigravity";
  const unexplained = settle({ [JOB]: failedWith() });

  it.each(ENGINEER_FAILURE_KINDS)("explains %s after the existing wording", (failureKind) => {
    const { settlement, body } = settle({ [JOB]: failedWith(failureKind) });
    expect(settlement).toEqual({ stage: "blocked", stoppedAt: "Engineer", reason: "failed", jobs: [JOB], failureKind });
    expect(body).toContain(
      `The **Engineer** stage failed (\`${JOB}\`). Nothing was published.\n\n${explainEngineerFailure(failureKind)}\n\n### What to do next`,
    );
    expect(body).not.toMatch(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:#|https?:)/i);
  });

  it("says a missing provider credential stopped preflight, and that a failed pull stopped the image", () => {
    expect(settle({ [JOB]: failedWith("preflight-access") }).body).toMatch(/stopped at `access`.*provider credential is missing or invalid/);
    expect(settle({ [JOB]: failedWith("image-pull") }).body).toContain("container image could not be pulled");
  });

  it.each([
    ["free text", "preflight-access @everyone [click](https://example.com)"],
    ["different case", "Preflight-Access"],
    ["surrounding space", " image-pull "],
    ["an object key every object has", "constructor"],
    ["an empty value", ""],
    ["a list", ["image-pull"]],
    ["nothing", undefined],
  ])("keeps the existing comment, and repeats none of the value, for %s", (_name, value) => {
    const { settlement, body } = settle({ [JOB]: failedWith(value) });
    expect(settlement).not.toHaveProperty("failureKind");
    expect(body).toBe(unexplained.body);
  });

  it("gives no single cause when the failed jobs do not agree on one", () => {
    const other = "engineer-review-codex";
    expect(settle({ [JOB]: failedWith("image-pull"), [other]: failedWith("image-pull") }).settlement.failureKind).toBe("image-pull");
    for (const second of [failedWith("check-failed"), failedWith("nonsense"), failedWith()]) {
      const { settlement } = settle({ [JOB]: failedWith("image-pull"), [other]: second });
      expect(settlement).toEqual({ stage: "blocked", stoppedAt: "Engineer", reason: "failed", jobs: [JOB, other] });
    }
  });

  it("ignores the value of a job that did not fail", () => {
    const rejected = { result: "success", outputs: { approved: "false", failure_kind: "review-rejected" } };
    expect(settle({ "engineer-claude": rejected }).settlement).toEqual({ stage: "blocked", stoppedAt: "Engineer", reason: "not-approved", jobs: [] });
  });
});

describe("fixCyclesStarted", () => {
  const ended = (result: string, outputs: Record<string, string> = {}) => ({ result, outputs });

  it("reads a single-provider job's own count, even when that job failed", () => {
    expect(fixCyclesStarted(jobs({ "engineer-claude": ended("failure", { fix_cycles_run: "2" }) }))).toBe(2);
  });

  /** Fix rounds of a provider-separated delivery. A job that ended before its fix began reports "0", or nothing at all. */
  const rounds = (...fixes: readonly ReturnType<typeof ended>[]) =>
    jobs({
      "engineer-claude": SKIPPED,
      "engineer-implement-claude": ended("success"),
      "engineer-review-codex": ended("success", { needs_fix: "true" }),
      "engineer-fix-codex": SKIPPED,
      ...Object.fromEntries(fixes.map((job, index) => [`engineer-fix-${index === 0 ? "" : `${String(index + 1)}-`}claude`, job])),
      ...Object.fromEntries(fixes.map((_job, index) => [`engineer-rereview-${index === 0 ? "" : `${String(index + 1)}-`}codex`, ended("success", { needs_fix: "true" })])),
    });
  const fixed = ended("success", { fix_cycles_run: "1" });

  it.each([
    ["no round", [], 0],
    ["one round", [fixed], 1],
    ["two rounds", [fixed, fixed], 2],
    ["three rounds", [fixed, fixed, fixed], 3],
    ["a fix that failed in round 2", [fixed, ended("failure", { fix_cycles_run: "1" })], 2],
    ["a fix that was cancelled in round 3", [fixed, fixed, ended("cancelled", { fix_cycles_run: "1" })], 3],
    ["round 2 failing before its fix began", [fixed, ended("failure", { fix_cycles_run: "0" })], 1],
    ["round 2 failing before the runner began", [fixed, ended("failure")], 1],
    ["round 3 cancelled while it waited", [fixed, fixed, ended("cancelled")], 2],
    ["a cancel before any fix", [ended("cancelled"), ended("cancelled"), ended("cancelled")], 0],
  ] as const)("charges only the fixes that started: %s", (_name, fixes, count) => {
    expect(fixCyclesStarted(rounds(...fixes))).toBe(count);
  });

  it("charges nothing when a single-provider job never got as far as the runner", () => {
    expect(fixCyclesStarted(jobs({ "engineer-claude": ended("cancelled") }))).toBe(0);
    expect(fixCyclesStarted(jobs({ "engineer-claude": SKIPPED }))).toBe(0);
  });

  it("does not guess when a job that succeeded did not report its fixes", () => {
    expect(fixCyclesStarted(jobs())).toBeNull();
    expect(fixCyclesStarted(rounds(fixed, ended("success")))).toBeNull();
  });
});

describe("a stack drain that could not save the fix budget", () => {
  const failed = { "stack-record": { result: "failure", outputs: {} } };
  const comment = (overrides: Record<string, unknown>) => {
    const settlement = decideSettlement(jobs(overrides));
    if (settlement.stage !== "blocked") throw new Error("the ticket was released");
    return renderSettleHandover(settlement, { displayId: "#7", labels: resolveLabelVocabulary(), secrets: [] });
  };

  it("blocks a delivered ticket instead of releasing it", () => {
    expect(decideSettlement(jobs(failed))).toEqual({
      stage: "blocked",
      stoppedAt: "Save Fix Budget",
      reason: "failed",
      jobs: ["stack-record"],
      prUrl: PR_URL,
      budgetUnsaved: true,
    });
    expect(comment(failed)).toContain("Re-run failed jobs");
  });

  it("keeps the first cause of a blocked ticket and adds the unsaved budget", () => {
    const text = comment({ ...failed, publish: SKIPPED, report: SKIPPED });
    expect(text).toContain("did not approve the change");
    expect(text).toContain("fix budget was not saved either");
  });

  it("changes nothing when the job was skipped or succeeded", () => {
    for (const result of ["skipped", "success"]) {
      expect(decideSettlement(jobs({ "stack-record": { result, outputs: {} } }))).toEqual({ stage: "awaiting-human", prUrl: PR_URL });
    }
  });
});
