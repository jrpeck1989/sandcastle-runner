/** The stack queue drained by GitHub Actions: whole workflow runs, each started by the one before it. */
import { describe, expect } from "vitest";
import { ciDrainTest, type WorkflowRun } from "./helpers/ci-drain.ts";
import { ticket } from "./helpers/stack-project.ts";

const tickets = (runs: readonly WorkflowRun[]) => runs.map((run) => run.ticket);
const counts = (runs: readonly WorkflowRun[]) => runs.map((run) => run.inputs?.["drain-count"]);
const last = (runs: readonly WorkflowRun[]): WorkflowRun => {
  const run = runs.at(-1);
  if (run === undefined) throw new Error("no run started");
  return run;
};

describe.concurrent("GitHub Actions stack drain", { timeout: 120_000 }, () => {
  ciDrainTest("works through a dependency chain, one full workflow run per ticket", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2, { blockedBy: [1] }), ticket(3)]);

    const runs = await ci.start();

    expect(tickets(runs), last(runs).jobs["stack-drain"].log).toEqual(["1", "2", "3"]);
    expect(counts(runs)).toEqual(["", "1", "2"]);
    for (const run of runs) {
      for (const job of ["plan-claim", "publish", "report", "settle", "stack-drain"] as const) {
        expect(run.jobs[job].result, run.jobs[job].log).toBe("success");
      }
    }
    expect(last(runs).jobs["stack-drain"].outputs).toMatchObject({ continue: "false", drain_count: "3", outcome: "idle" });
    expect(ci.github.pull(ci.pullOf(2))).toMatchObject({ state: "open", merged: false, baseRef: "factory/issue-1" });
    expect(ci.github.stackMembers()).toEqual([{ number: 1, pulls: [ci.pullOf(1), ci.pullOf(2)] }]);
    expect(ci.github.labels(3)).toContain("factory:awaiting-human");
  });

  ciDrainTest("holds maxTicketsPerDrain across runs, and a later run goes on from there", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2), ticket(3)], { stack: { maxTicketsPerDrain: 2 } });

    const first = await ci.start();
    expect(tickets(first)).toEqual(["1", "2"]);
    expect(last(first).jobs["stack-drain"].outputs).toMatchObject({ continue: "false", outcome: "limit-reached" });

    expect(tickets(await ci.start())).toEqual(["3"]);
  });

  ciDrainTest("stops after one run when nothing can start", async ({ create }) => {
    const ci = await create([ticket(1, { labels: ["ready-for-agent", "factory:run", "factory:blocked"] })]);

    const runs = await ci.start();

    expect(tickets(runs)).toEqual([null]);
    expect(last(runs).jobs["stack-drain"].outputs).toMatchObject({ continue: "false", outcome: "idle" });
  });

  ciDrainTest("stops when a delivery fails", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2)]);
    ci.crash("implement 1");

    const runs = await ci.start();

    expect(tickets(runs)).toEqual(["1"]);
    expect(last(runs).jobs["stack-drain"].outputs).toMatchObject({ continue: "false", outcome: "delivery-failed" });
    expect(ci.github.labels(1)).toContain("factory:blocked");
  });

  ciDrainTest.for(["publish", "report", "settle"] as const)("stops when the %s job fails", async (job, { create }) => {
    const ci = await create([ticket(1), ticket(2)], { failJob: { run: 0, job } });

    const runs = await ci.start();

    expect(tickets(runs)).toEqual(["1"]);
    expect(last(runs).jobs["stack-drain"].outputs).toMatchObject({ continue: "false", outcome: "delivery-failed" });
  });

  ciDrainTest("moves on after a rejected change, and never restarts its spent budget", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2)]);
    ci.reviewer(1, ...Array<"reject">(8).fill("reject"));

    expect(tickets(await ci.start())).toEqual(["1", "2"]);
    expect(ci.github.labels(1)).toContain("factory:blocked");
    expect(ci.github.labels(2)).toContain("factory:awaiting-human");
    ci.takeCalls();

    // Nothing was published, so the work starts over, but a hand-back buys no new fixes.
    ci.github.removeLabel(1, "factory:blocked");
    await ci.start();
    expect(ci.takeCalls()).toEqual(["implement 1", "review 1"]);
  });

  ciDrainTest("drains with separate providers, including a restack and a change request", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2, { blockedBy: [1] })], { split: true });
    ci.reviewer(1, "reject", "approve");

    const first = await ci.start();
    expect(tickets(first), last(first).jobs["stack-drain"].log).toEqual(["1", "2"]);
    expect(ci.takeCalls()).toEqual(["implement 1", "review 1", "fix 1", "review 1", "implement 2", "review 2"]);
    expect(first[0]?.jobs.settle.outputs.fix_cycles_run).toBe("1");

    await ci.project.pushAsPerson("main", "other.txt", "new work\n");
    expect(tickets(await ci.start())).toEqual([null, "1", "2"]);
    expect(ci.takeCalls()).toEqual(["review 1", "review 2"]);

    ci.github.addReview(ci.pullOf(2), { id: 501, state: "CHANGES_REQUESTED", body: "Please name the unit." });
    ci.reviewer(2, "reject", "approve");
    expect(tickets(await ci.start())).toEqual(["2"]);
    expect(ci.takeCalls()).toEqual(["review 2", "fix 2", "review 2"]);
    expect(ci.prompts("fix").at(-1)).toContain("Please name the unit.");
    expect(ci.github.labels(2)).toContain("factory:awaiting-human");
  });

  ciDrainTest("restacks after the default branch moves, then reviews every moved pull request again", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2, { blockedBy: [1] })]);
    await ci.start();
    ci.takeCalls();
    const before = await ci.project.remoteTip("factory/issue-1");
    const main = await ci.project.pushAsPerson("main", "other.txt", "new work\n");

    const runs = await ci.start();

    expect(tickets(runs), last(runs).jobs["stack-drain"].log).toEqual([null, "1", "2"]);
    expect(counts(runs)).toEqual(["", "0", "1"]);
    expect(runs[0]?.jobs["plan-claim"].log).toContain("The Drain job has to restack");
    expect(ci.takeCalls()).toEqual(["review 1", "review 2"]);
    expect(await ci.project.remoteTip("factory/issue-1")).not.toBe(before);
    expect(ci.github.pull(ci.pullOf(1))).toMatchObject({ baseSha: main });
    expect(ci.github.labels(2)).toContain("factory:awaiting-human");
  });

  ciDrainTest("retargets the child after its parent merges", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2, { blockedBy: [1] })]);
    await ci.start();
    ci.takeCalls();
    await ci.project.gitAsPerson(["fetch", "--quiet", "origin"]);
    await ci.project.gitAsPerson(["checkout", "--quiet", "-B", "main", "origin/main"]);
    await ci.project.gitAsPerson(["merge", "--quiet", "--squash", "origin/factory/issue-1"]);
    await ci.project.gitAsPerson(["commit", "--quiet", "-m", "Deliver part 1"]);
    await ci.project.gitAsPerson(["push", "--quiet", "origin", "main"]);
    ci.github.markMerged(ci.pullOf(1));
    ci.github.closeIssue(1);

    const runs = await ci.start();

    expect(tickets(runs), last(runs).jobs["stack-drain"].log).toEqual([null, "2"]);
    expect(ci.github.pull(ci.pullOf(2))).toMatchObject({ baseRef: "main" });
    expect(ci.takeCalls()).toEqual(["review 2"]);
  });

  ciDrainTest("answers a formal change request first, with its own budget", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2)], { stack: { maxTicketsPerDrain: 1, maxChangeRequestFixCycles: 1 } });
    await ci.start();
    ci.takeCalls();
    ci.github.addReview(ci.pullOf(1), { id: 501, state: "CHANGES_REQUESTED", body: "Please name the unit." });

    expect(tickets(await ci.start())).toEqual(["1"]);
    expect(ci.takeCalls()).toEqual(["fix 1", "review 1"]);
    expect(ci.prompts("fix")[0]).toContain("Please name the unit.");
    expect((await ci.project.remoteLog("factory/issue-1", "main")).map((commit) => commit.subject)).toEqual(["Fix part 1", "Build part 1", "Start factory work on #1"]);

    // The answered request does not come back, so the next drain takes the next ticket.
    expect(tickets(await ci.start())).toEqual(["2"]);
  });

  ciDrainTest("blocks a change request again without a model call once its budget is spent", async ({ create }) => {
    const ci = await create([ticket(1)], { stack: { maxChangeRequestFixCycles: 1 } });
    await ci.start();
    ci.github.addReview(ci.pullOf(1), { id: 501, state: "CHANGES_REQUESTED", body: "Please name the unit." });
    ci.reviewer(1, "reject", "reject", "reject");
    await ci.start();
    expect(ci.github.labels(1)).toContain("factory:blocked");
    ci.takeCalls();

    ci.github.removeLabel(1, "factory:blocked");
    const runs = await ci.start();

    expect(tickets(runs)).toEqual([null]);
    expect(ci.takeCalls()).toEqual([]);
    expect(ci.github.labels(1)).toContain("factory:blocked");
    expect(ci.github.commentsOn(1).at(-1)).toContain("already used its 1 fix cycle(s)");
  });

  ciDrainTest("picks up a leftover branch that has to move first, without building it again", async ({ create }) => {
    const ci = await create([ticket(1)]);
    ci.github.failNextMutation("/pulls", 500);
    await ci.start();
    expect(ci.github.labels(1)).toContain("factory:blocked");
    expect(await ci.project.remoteHas("factory/issue-1")).toBe(true);
    ci.github.removeLabel(1, "factory:blocked");
    await ci.project.pushAsPerson("main", "other.txt", "new work\n");
    ci.takeCalls();

    const runs = await ci.start();

    expect(runs[0]?.jobs["plan-claim"].log).toContain("Nothing can start yet");
    expect(tickets(runs), last(runs).jobs["stack-drain"].log).toEqual([null, "1"]);
    expect(ci.takeCalls()).toEqual(["review 1"]);
    expect(ci.github.labels(1)).toContain("factory:awaiting-human");
  });

  ciDrainTest("delivers only the ticket a person names", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2)]);

    const runs = await ci.start({ issue: "2", mode: "live", "drain-count": "" });

    expect(tickets(runs)).toEqual(["2"]);
    expect(last(runs).jobs["stack-drain"].outputs.outcome).toBe("explicit-ticket");
  });

  ciDrainTest("leaves runs without autoDrain as they are", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2)], { stack: { autoDrain: false } });

    const runs = await ci.start();

    expect(tickets(runs)).toEqual(["1"]);
    expect(last(runs).jobs["plan-claim"].outputs.auto_drain).toBe("false");
    expect(last(runs).jobs["stack-drain"].result).toBe("skipped");
  });

  ciDrainTest("continues a drain that a schedule started in live mode", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2)]);

    const runs = await ci.start(null);

    expect(tickets(runs)).toEqual(["1", "2"]);
    expect(runs[1]?.inputs).toEqual({ mode: "live", "drain-count": "1" });
  });

  ciDrainTest("reports in simulated mode without starting another run", async ({ create }) => {
    const ci = await create([ticket(1)]);

    const runs = await ci.start({ issue: "", mode: "simulated", "drain-count": "" });

    expect(runs).toHaveLength(1);
    expect(last(runs).jobs["stack-drain"].log).toContain("Simulated:");
    expect(ci.github.mutations).toEqual([]);
  });

  ciDrainTest.for([
    ["the App has no Actions permission", { dispatchToken: false }, "Actions: Read and write"],
    ["GitHub refuses the dispatch", { dispatchStatus: 403 }, "Actions: Read and write"],
    ["the calling workflow does not declare the input", { declaredInputs: ["issue", "mode"] }, "declares these inputs: issue, mode, drain-count"],
  ] as const)("says what to set up when %s", async ([, options, message], { create }) => {
    const ci = await create([ticket(1), ticket(2)], options);

    const runs = await ci.start();

    expect(tickets(runs)).toEqual(["1"]);
    expect(last(runs).jobs["stack-continue"].result).toBe("failure");
    expect(last(runs).jobs["stack-continue"].log).toContain(message);
    expect(ci.github.labels(1)).toContain("factory:awaiting-human");
  });

  ciDrainTest.for([
    ["cannot be read", "ten", {}, "Invalid drain-count"],
    ["is at the limit", "10", {}, "the limit is 10"],
    ["comes with autoDrain off", "1", { stack: { autoDrain: false } }, "is off now"],
  ] as const)("refuses a drain count that %s before it claims anything", async ([, count, options, message], { create }) => {
    const ci = await create([ticket(1)], options);

    const runs = await ci.start({ issue: "", mode: "live", "drain-count": count });

    expect(runs).toHaveLength(1);
    expect(last(runs).jobs["plan-claim"].result).toBe("failure");
    expect(last(runs).jobs["plan-claim"].log).toContain(message);
    expect(ci.github.mutations).toEqual([]);
  });
});
