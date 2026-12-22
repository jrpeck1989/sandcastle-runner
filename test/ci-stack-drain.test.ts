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

// Not concurrent: every test starts many processes, and more at once make timing tests in other files fail.
describe("GitHub Actions stack drain", { timeout: 120_000 }, () => {
  ciDrainTest("works through a dependency chain, one full workflow run per ticket", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2, { blockedBy: [1] }), ticket(3)]);

    const runs = await ci.start();

    expect(tickets(runs), last(runs).job("stack-drain").log).toEqual(["1", "2", "3"]);
    expect(counts(runs)).toEqual(["", "1", "2"]);
    for (const run of runs) {
      for (const job of ["plan-claim", "publish", "report", "stack-record", "settle", "stack-drain"] as const) {
        expect(run.job(job).result, run.job(job).log).toBe("success");
      }
    }
    expect(last(runs).job("stack-drain").outputs).toMatchObject({ continue: "false", drain_count: "3" });
    expect(last(runs).job("stack-drain").log).toContain("**Stopped** (idle)");
    expect(ci.github.pull(ci.pullOf(2))).toMatchObject({ state: "open", merged: false, baseRef: "factory/issue-1" });
    expect(ci.github.stackMembers()).toEqual([{ number: 1, pulls: [ci.pullOf(1), ci.pullOf(2)] }]);
    expect(ci.github.labels(3)).toContain("factory:awaiting-human");
  });

  ciDrainTest("holds maxTicketsPerDrain across runs, and a later run goes on from there", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2), ticket(3)], { stack: { maxTicketsPerDrain: 2 } });

    const first = await ci.start();
    expect(tickets(first)).toEqual(["1", "2"]);
    expect(last(first).job("stack-drain").outputs).toMatchObject({ continue: "false" });
    expect(last(first).job("stack-drain").log).toContain("**Stopped** (limit-reached)");

    expect(tickets(await ci.start())).toEqual(["3"]);
  });

  ciDrainTest("stops after one run when nothing can start", async ({ create }) => {
    const ci = await create([ticket(1, { labels: ["ready-for-agent", "factory:run", "factory:blocked"] })]);

    const runs = await ci.start();

    expect(tickets(runs)).toEqual([null]);
    expect(last(runs).job("stack-drain").outputs).toMatchObject({ continue: "false" });
    expect(last(runs).job("stack-drain").log).toContain("**Stopped** (idle)");
  });

  ciDrainTest("stops when a delivery fails", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2)]);
    ci.crash("implement 1");

    const runs = await ci.start();

    expect(tickets(runs)).toEqual(["1"]);
    expect(last(runs).job("stack-drain").outputs).toMatchObject({ continue: "false" });
    expect(last(runs).job("stack-drain").log).toContain("**Stopped** (delivery-failed)");
    expect(ci.github.labels(1)).toContain("factory:blocked");
  });

  ciDrainTest.for(["publish", "report", "settle"] as const)("stops when the %s job fails", async (job, { create }) => {
    const ci = await create([ticket(1), ticket(2)], { interrupt: { [job]: "failure" } });

    const runs = await ci.start();

    expect(tickets(runs)).toEqual(["1"]);
    expect(last(runs).job("stack-drain").outputs).toMatchObject({ continue: "false" });
    expect(last(runs).job("stack-drain").log).toContain("**Stopped** (delivery-failed)");
  });

  ciDrainTest("passes over a ticket whose parent issue is empty", async ({ create }) => {
    const ci = await create([ticket(9, { labels: [], subIssues: 1, body: "" }), ticket(1, { parent: 9 }), ticket(2)]);

    const runs = await ci.start();

    expect(tickets(runs), last(runs).job("plan-claim").log).toEqual(["2"]);
    expect(runs[0]?.job("plan-claim").log).toContain("Passed over #1");
    expect(last(runs).job("stack-drain").log).toContain("Ticket 1 was passed over");
  });

  ciDrainTest("delivers only the ticket a person names", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2)]);

    const runs = await ci.start({ issue: "2", mode: "live", "drain-count": "" });

    expect(tickets(runs)).toEqual(["2"]);
    expect(last(runs).job("stack-drain").log).toContain("**Stopped** (explicit-ticket)");
  });

  ciDrainTest("leaves runs without autoDrain as they are", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2)], { stack: { autoDrain: false } });

    const runs = await ci.start();

    expect(tickets(runs)).toEqual(["1"]);
    expect(last(runs).job("plan-claim").outputs.auto_drain).toBe("false");
    expect(last(runs).job("stack-drain").result).toBe("skipped");
  });

  ciDrainTest("warns when autoDrain is on but the workflow input is not", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2)], { stackDrain: false });

    const runs = await ci.start();

    expect(tickets(runs)).toEqual(["1"]);
    expect(last(runs).job("plan-claim").log).toContain("was not given stack-drain: true");
    expect(last(runs).job("stack-drain").result).toBe("skipped");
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
    expect(last(runs).job("stack-drain").log).toContain("Simulated:");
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
    expect(last(runs).job("stack-continue").result).toBe("failure");
    expect(last(runs).job("stack-continue").log).toContain(message);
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
    expect(last(runs).job("plan-claim").result).toBe("failure");
    expect(last(runs).job("plan-claim").log).toContain(message);
    expect(ci.github.mutations).toEqual([]);
  });
});
