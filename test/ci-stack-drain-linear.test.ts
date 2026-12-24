/** End-to-end GitHub Actions stack drain for Linear: fake Linear GraphQL + fake GitHub + real bare git repository. */
import { describe, expect } from "vitest";
import { linearCiDrainTest, type WorkflowRun } from "./helpers/ci-drain.ts";
import { mergeOnGitHub } from "./helpers/github-merge.ts";
import { queuedTicket } from "./helpers/linear-on-github.ts";

const tickets = (runs: readonly WorkflowRun[]) => runs.map((run) => run.ticket);
const counts = (runs: readonly WorkflowRun[]) => runs.map((run) => run.inputs?.["drain-count"]);
const last = (runs: readonly WorkflowRun[]): WorkflowRun => {
  const run = runs.at(-1);
  if (run === undefined) throw new Error("no run started");
  return run;
};

const describeRun = (run: WorkflowRun): string =>
  run.started.map((id) => `[${id}: ${run.job(id).result}]\n${run.job(id).log}`).join("\n---\n");

const engTicket = (id: string, overrides: Parameters<typeof queuedTicket>[1] = {}) =>
  queuedTicket(id, {
    teamKey: "ENG",
    description: `Deliver ${id}.\n\n## Acceptance criteria\n\n- [ ] ${id} is implemented.\n`,
    ...overrides,
  });

// Not concurrent: every test runs whole workflows across child processes, and parallelism destabilizes timing tests.
describe("GitHub Actions stack drain: Linear parity", { timeout: 120_000 }, () => {
  linearCiDrainTest(
    "auto-discovers a single-team workspace, drains ENG-1 -> ENG-2 -> ENG-3 across runs up to maxTicketsPerDrain, registers a GitHub Native Stack, and idempotently attaches Runner PR URLs with zero comments",
    async ({ create }) => {
      const ci = await create(
        [
          engTicket("ENG-1"),
          engTicket("ENG-2", { blockedBy: ["ENG-1"] }),
          engTicket("ENG-3", { blockedBy: ["ENG-2"] }),
        ],
        { stack: { maxTicketsPerDrain: 2 } },
      );

      const first = await ci.start();

      expect(tickets(first), describeRun(last(first))).toEqual(["ENG-1", "ENG-2"]);
      expect(counts(first)).toEqual(["", "1"]);
      for (const run of first) {
        for (const job of ["plan-claim", "publish", "report", "stack-record", "settle", "stack-drain"] as const) {
          expect(run.job(job).result, run.job(job).log).toBe("success");
        }
      }
      expect(last(first).job("stack-drain").outputs).toMatchObject({ continue: "false", drain_count: "2" });
      expect(last(first).job("stack-drain").log).toContain("**Stopped** (limit-reached)");
      expect(ci.linear.requests.some((request) => request.operation === "ListTeams")).toBe(true);

      // Branches keep full prefixed TicketIds and form a registered GitHub Native Stack.
      expect(await ci.project.remoteHas("factory/issue-ENG-1")).toBe(true);
      expect(await ci.project.remoteHas("factory/issue-ENG-2")).toBe(true);
      const pr1 = ci.pullOf("ENG-1");
      const pr2 = ci.pullOf("ENG-2");
      expect(ci.github.pull(pr1)).toMatchObject({ state: "open", merged: false, baseRef: "main" });
      expect(ci.github.pull(pr2)).toMatchObject({ state: "open", merged: false, baseRef: "factory/issue-ENG-1" });
      expect(ci.github.stackMembers()).toEqual([{ number: 1, pulls: [pr1, pr2] }]);

      // Settle Ticket attached each Runner PR URL to Linear with zero happy-path comments.
      expect(ci.labels("ENG-1")).toContain("factory:awaiting-human");
      expect(ci.labels("ENG-2")).toContain("factory:awaiting-human");
      expect(ci.attachments("ENG-1").map((a) => a.url)).toEqual([`https://github.com/example-org/example-repo/pull/${String(pr1)}`]);
      expect(ci.attachments("ENG-2").map((a) => a.url)).toEqual([`https://github.com/example-org/example-repo/pull/${String(pr2)}`]);
      expect(ci.comments("ENG-1")).toEqual([]);
      expect(ci.comments("ENG-2")).toEqual([]);

      // Runtime LINEAR_API_KEY secret boundary: strictly Plan & Claim, Settle Ticket, and Drain Stack Queue.
      expect([...ci.jobsWithLinearKey].sort()).toEqual(["plan-claim", "settle", "stack-drain"]);

      // A subsequent run picks up ENG-3, extends the GitHub Native Stack, and stops idle.
      const second = await ci.start();

      expect(tickets(second), last(second).job("stack-drain").log).toEqual(["ENG-3"]);
      expect(last(second).job("stack-drain").log).toContain("**Stopped** (idle)");
      const pr3 = ci.pullOf("ENG-3");
      expect(ci.github.pull(pr3)).toMatchObject({ state: "open", merged: false, baseRef: "factory/issue-ENG-2" });
      expect(ci.github.stackMembers()).toEqual([{ number: 1, pulls: [pr1, pr2, pr3] }]);
      expect(ci.labels("ENG-3")).toContain("factory:awaiting-human");
      expect(ci.attachments("ENG-3").map((a) => a.url)).toEqual([`https://github.com/example-org/example-repo/pull/${String(pr3)}`]);
      expect(ci.comments("ENG-3")).toEqual([]);
      expect([...ci.jobsWithLinearKey].sort()).toEqual(["plan-claim", "settle", "stack-drain"]);
    },
  );

  linearCiDrainTest(
    "refuses a multi-team Linear workspace when tracker.teamKey is omitted, with zero Linear or GitHub mutations",
    async ({ create }) => {
      const ci = await create(
        [
          engTicket("OPS-1", { teamKey: "OPS" }),
          engTicket("ENG-1"),
        ],
        {
          linear: {
            teams: [
              { id: "team-uuid-ops", key: "OPS" },
              { id: "team-uuid-eng", key: "ENG" },
            ],
          },
        },
      );

      const runs = await ci.start();

      expect(runs).toHaveLength(1);
      expect(last(runs).job("plan-claim").result).toBe("failure");
      expect(last(runs).job("plan-claim").log).toContain("ENG, OPS");
      expect(last(runs).job("plan-claim").log).toContain("tracker.teamKey");
      expect(ci.linear.mutations).toEqual([]);
      expect(ci.github.mutations).toEqual([]);
    },
  );

  linearCiDrainTest(
    "reconciles a merged main-branch Runner PR to done, unblocks merge-required Factory Constraints, restacks upper layers with recovery branches, re-reviews, and keeps PR attachments idempotent",
    async ({ create }) => {
      const ci = await create([
        engTicket("ENG-1", {
          stateType: "started",
          labels: ["ready-for-agent", "factory:run", "backend"],
        }),
        engTicket("ENG-2", { blockedBy: ["ENG-1"] }),
        engTicket("ENG-3", {
          blockedBy: ["ENG-1"],
          description: "Deliver ENG-3.\n\n## Factory constraints\n\n- Requires merge: ENG-1\n",
        }),
      ]);

      // First pass delivers ENG-1 and ENG-2 (stacked). ENG-3 waits until ENG-1 merges into main.
      const first = await ci.start();
      expect(tickets(first), last(first).job("stack-drain").log).toEqual(["ENG-1", "ENG-2"]);
      ci.takeCalls();

      const pr1 = ci.pullOf("ENG-1");
      const pr2 = ci.pullOf("ENG-2");
      const eng2BeforeRestack = await ci.project.remoteTip("factory/issue-ENG-2");
      const eng2AttachmentId = ci.attachments("ENG-2")[0]?.id;
      expect(eng2AttachmentId).toBeDefined();

      // Human merges ENG-1's Runner PR into the Main Branch.
      const mainAfterMerge = await mergeOnGitHub(ci.project, "factory/issue-ENG-1", "squash");
      ci.github.markMerged(pr1);

      // Next Drain (e.g. triggered by Drain After Merge) reconciles ENG-1 -> done, restacks ENG-2 onto main, re-reviews ENG-2, and unblocks ENG-3.
      const second = await ci.start();

      expect(tickets(second), last(second).job("stack-drain").log).toEqual([null, "ENG-2", "ENG-3"]);
      expect(ci.takeCalls()).toEqual(["review ENG-2", "implement ENG-3", "review ENG-3"]);

      // ENG-1 reconciled cleanly: done added, awaiting-human and run removed, unrelated labels and native Linear state preserved.
      expect(ci.labels("ENG-1")).toEqual(["ready-for-agent", "backend", "factory:done"]);
      expect(ci.linear.issuesById.get("ENG-1")?.stateType).toBe("started");

      // ENG-2 was restacked onto main, saved a Recovery Branch, updated its PR base, and kept a single idempotent PR attachment with zero comments.
      expect(ci.github.pull(pr2)).toMatchObject({ baseRef: "main", baseSha: mainAfterMerge });
      expect(await ci.project.remoteTip(`factory/recovery/factory-issue-ENG-2/restack-${eng2BeforeRestack.slice(0, 7)}`)).toBe(
        eng2BeforeRestack,
      );
      expect(ci.labels("ENG-2")).toContain("factory:awaiting-human");
      expect(ci.attachments("ENG-2")).toHaveLength(1);
      expect(ci.attachments("ENG-2")[0]?.id).toBe(eng2AttachmentId);
      expect(ci.comments("ENG-2")).toEqual([]);

      // ENG-3 (merge-required constraint on ENG-1) built on main and settled cleanly.
      const pr3 = ci.pullOf("ENG-3");
      expect(ci.github.pull(pr3)).toMatchObject({ state: "open", baseRef: "main" });
      expect(ci.labels("ENG-3")).toContain("factory:awaiting-human");
      expect(ci.attachments("ENG-3").map((a) => a.url)).toEqual([`https://github.com/example-org/example-repo/pull/${String(pr3)}`]);
      expect(ci.comments("ENG-3")).toEqual([]);
    },
  );

  linearCiDrainTest(
    "leaves non-main merges and Blocked tickets untouched during post-merge reconciliation and draining",
    async ({ create }) => {
      const ci = await create([
        engTicket("ENG-1"),
        engTicket("ENG-2", { blockedBy: ["ENG-1"] }),
      ]);

      const first = await ci.start();
      expect(tickets(first)).toEqual(["ENG-1", "ENG-2"]);
      const pr1 = ci.pullOf("ENG-1");
      const pr2 = ci.pullOf("ENG-2");
      expect(ci.github.pull(pr2).baseRef).toBe("factory/issue-ENG-1");

      // ENG-1 is Blocked and its PR merged into main; ENG-2 is awaiting-human but its PR merged into non-main branch factory/issue-ENG-1.
      ci.setLabels("ENG-1", ["ready-for-agent", "factory:run", "factory:blocked"]);
      ci.github.markMerged(pr1);
      ci.github.markMerged(pr2);
      const mutationsBefore = ci.linear.mutations.length;

      const second = await ci.start();

      expect(tickets(second)).toEqual([null]);
      expect(ci.linear.mutations.slice(mutationsBefore)).toEqual([]);
      expect(ci.labels("ENG-1")).toEqual(["ready-for-agent", "factory:run", "factory:blocked"]);
      expect(ci.labels("ENG-2")).toEqual(["ready-for-agent", "factory:run", "factory:awaiting-human"]);
    },
  );

  linearCiDrainTest(
    "prioritizes Formal Change Requests (with per-review Repair State fix budget) and failing-check repairs on Linear Runner PRs over new stack work",
    async ({ create }) => {
      const ci = await create(
        [
          engTicket("ENG-1"),
          engTicket("ENG-2"),
          engTicket("ENG-3"),
        ],
        { stack: { maxTicketsPerDrain: 2, maxChangeRequestFixCycles: 1 } },
      );

      // Deliver ENG-1 and ENG-2 first; ENG-3 remains queued new work.
      const initial = await ci.start();
      expect(tickets(initial), last(initial).job("stack-drain").log).toEqual(["ENG-1", "ENG-2"]);
      ci.takeCalls();

      const pr1 = ci.pullOf("ENG-1");
      const pr2 = ci.pullOf("ENG-2");
      const pr1AttachmentId = ci.attachments("ENG-1")[0]?.id;
      const pr2AttachmentId = ci.attachments("ENG-2")[0]?.id;

      // ENG-1 has a failing CI check; ENG-2 has a Formal Change Request; ENG-3 is queued new stack work.
      ci.github.addCheckRun(pr1, { name: "ci/check", conclusion: "failure" });
      ci.github.addReview(pr2, { id: 501, state: "CHANGES_REQUESTED", body: "Please clarify the return type." });

      const repaired = await ci.start();

      expect(tickets(repaired), last(repaired).job("stack-drain").log).toEqual(["ENG-2", "ENG-1"]);
      expect(ci.takeCalls()).toEqual(["fix ENG-2", "review ENG-2", "fix ENG-1", "review ENG-1"]);
      const fixPrompts = ci.prompts("fix");
      expect(fixPrompts[0]).toContain("Please clarify the return type.");
      expect(fixPrompts[1]).toContain("ci/check");
      expect(ci.labels("ENG-1")).toContain("factory:awaiting-human");
      expect(ci.labels("ENG-2")).toContain("factory:awaiting-human");
      expect(ci.attachments("ENG-1")).toHaveLength(1);
      expect(ci.attachments("ENG-1")[0]?.id).toBe(pr1AttachmentId);
      expect(ci.attachments("ENG-2")).toHaveLength(1);
      expect(ci.attachments("ENG-2")[0]?.id).toBe(pr2AttachmentId);
      expect(ci.comments("ENG-1")).toEqual([]);
      expect(ci.comments("ENG-2")).toEqual([]);

      // Per-review Repair State fix budget: a new Formal Change Request on ENG-2 gets 1 fix cycle; exhausting it blocks ENG-2 and lets ENG-3 proceed.
      ci.github.addReview(pr2, { id: 502, state: "CHANGES_REQUESTED", body: "Please extract a helper." });
      ci.reviewer("ENG-2", "reject", "reject");

      const exhausted = await ci.start();

      expect(tickets(exhausted), last(exhausted).job("stack-drain").log).toEqual(["ENG-2", "ENG-3"]);
      expect(ci.labels("ENG-2")).toContain("factory:blocked");
      expect(ci.comments("ENG-2").length).toBeGreaterThan(0);
      expect(ci.labels("ENG-3")).toContain("factory:awaiting-human");
      ci.takeCalls();

      // Handing ENG-2 back without pushing a fix re-blocks it via durable Repair State with zero model calls.
      ci.removeLabel("ENG-2", "factory:blocked");
      const handedBack = await ci.start();

      expect(tickets(handedBack)).toEqual([null]);
      expect(ci.takeCalls()).toEqual([]);
      expect(ci.labels("ENG-2")).toContain("factory:blocked");
      expect(ci.comments("ENG-2").at(-1)).toContain("already used its 1 fix cycle(s)");
    },
  );
});
