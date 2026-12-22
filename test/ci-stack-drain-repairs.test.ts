/** Repairs in a GitHub Actions stack drain: restacks, change requests, and the fix budgets that outlive a run. */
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
describe("GitHub Actions stack drain: repairs", { timeout: 120_000 }, () => {
  ciDrainTest("keeps the ticket out of the queue when its fix budget could not be saved", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2)], { failJob: { run: 0, job: "stack-record" } });

    const runs = await ci.start();

    expect(tickets(runs)).toEqual(["1"]);
    expect(last(runs).jobs["stack-drain"].outputs.outcome).toBe("delivery-failed");
    expect(ci.github.labels(1)).toContain("factory:blocked");
    expect(ci.github.commentsOn(1).at(-1)).toContain("could not save how many fixes");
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
});
