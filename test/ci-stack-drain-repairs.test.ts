/** Repairs in a GitHub Actions stack drain: restacks, change requests, and the fix budgets that outlive a run. */
import { describe, expect } from "vitest";
import { ciDrainTest, type WorkflowRun } from "./helpers/ci-drain.ts";
import { mergeOnGitHub, rebaseLikeGitHub } from "./helpers/github-merge.ts";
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
    const ci = await create([ticket(1), ticket(2)], { interrupt: { "stack-record": "failure" } });

    const runs = await ci.start();

    expect(tickets(runs)).toEqual(["1"]);
    expect(last(runs).job("stack-drain").log).toContain("**Stopped** (delivery-failed)");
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
    expect(tickets(first), last(first).job("stack-drain").log).toEqual(["1", "2"]);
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

    expect(tickets(runs), last(runs).job("stack-drain").log).toEqual([null, "1", "2"]);
    expect(counts(runs)).toEqual(["", "0", "1"]);
    expect(runs[0]?.job("plan-claim").log).toContain("The Drain job has to restack");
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

    expect(tickets(runs), last(runs).job("stack-drain").log).toEqual([null, "2"]);
    expect(ci.github.pull(ci.pullOf(2))).toMatchObject({ baseRef: "main" });
    expect(ci.takeCalls()).toEqual(["review 2"]);
  });

  ciDrainTest("carries on after GitHub merged the parent and rebased the child, which drops the base record", async ({ create }) => {
    const ci = await create([ticket(1), ticket(2, { blockedBy: [1] })]);
    await ci.start();
    ci.takeCalls();
    const trunk = await mergeOnGitHub(ci.project, "factory/issue-1", "merge");
    const rebased = await rebaseLikeGitHub(ci.project, "factory/issue-2", "factory/issue-1", "main");
    ci.github.markMerged(ci.pullOf(1));
    ci.github.closeIssue(1);

    const runs = await ci.start();

    expect(tickets(runs), last(runs).job("stack-drain").log).toEqual([null, "2"]);
    expect(ci.takeCalls()).toEqual(["review 2"]);
    expect(ci.github.pull(ci.pullOf(2))).toMatchObject({ baseRef: "main" });
    expect((await ci.project.remoteLog("factory/issue-2", trunk)).map((commit) => commit.subject)).toEqual(["Build part 2", "Start factory work on #2"]);
    expect(await ci.project.remoteTip(`factory/recovery/factory-issue-2/restack-${rebased.slice(0, 7)}`)).toBe(rebased);
    expect(ci.github.labels(2)).toContain("factory:awaiting-human");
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

    expect(runs[0]?.job("plan-claim").log).toContain("Nothing can start yet");
    expect(tickets(runs), last(runs).job("stack-drain").log).toEqual([null, "1"]);
    expect(ci.takeCalls()).toEqual(["review 1"]);
    expect(ci.github.labels(1)).toContain("factory:awaiting-human");
  });

  ciDrainTest("gives each run only the fixes that are left, and at most three with separate providers", async ({ create }) => {
    const ci = await create([ticket(1)], { split: true, stack: { maxChangeRequestFixCycles: 5 } });
    await ci.start();
    ci.takeCalls();
    ci.github.addReview(ci.pullOf(1), { id: 501, state: "CHANGES_REQUESTED", body: "Please name the unit." });
    ci.reviewer(1, ...Array<"reject">(12).fill("reject"));

    const first = await ci.start();
    expect(ci.takeCalls()).toEqual(["review 1", "fix 1", "review 1", "fix 1", "review 1", "fix 1", "review 1"]);
    expect(first[0]?.started).toEqual([
      "plan-claim", "engineer-implement-claude", "engineer-review-codex", "engineer-fix-claude", "engineer-rereview-codex",
      "engineer-fix-2-claude", "engineer-rereview-2-codex", "engineer-fix-3-claude", "engineer-rereview-3-codex",
      "stack-record", "settle", "stack-drain",
    ]);
    expect(first[0]?.artifacts).not.toContain("engineer-approved");
    expect(first[0]?.artifacts).not.toContain("engineer-output");

    ci.github.removeLabel(1, "factory:blocked");
    await ci.start();
    expect(ci.takeCalls()).toEqual(["review 1", "fix 1", "review 1", "fix 1", "review 1"]);

    ci.github.removeLabel(1, "factory:blocked");
    await ci.start();
    expect(ci.takeCalls()).toEqual([]);
    expect(ci.github.commentsOn(1).at(-1)).toContain("already used its 5 fix cycle(s)");
  });

  ciDrainTest.for(["failure", "cancelled"] as const)("charges a fix that ends with %s in round 2, but not the round that never began", async (result, { create }) => {
    const ci = await create([ticket(1)], { split: true, config: { maxFixCycles: 3 }, interrupt: { "engineer-fix-2-claude": result } });
    ci.reviewer(1, ...Array<"reject">(12).fill("reject"));

    const runs = await ci.start();
    expect(runs).toHaveLength(1);
    const first = runs[0];
    expect(first?.started, first?.job("settle").log).toEqual([
      "plan-claim", "engineer-implement-claude", "engineer-review-codex", "engineer-fix-claude", "engineer-rereview-codex",
      "engineer-fix-2-claude", "stack-record", "settle", "stack-drain",
    ]);
    expect(first?.job("engineer-fix-2-claude").result, first?.job("engineer-fix-2-claude").log).toBe(result);
    expect(first?.job("engineer-fix-2-claude").outputs.fix_cycles_run, first?.job("engineer-fix-2-claude").log).toBe("1");
    expect(first?.job("publish").result).toBe("skipped");
    expect(ci.takeCalls()).toEqual(["implement 1", "review 1", "fix 1", "review 1", "fix 1"]);

    ci.github.removeLabel(1, "factory:blocked");
    await ci.start();
    expect(ci.takeCalls().filter((call) => call === "fix 1")).toHaveLength(1);
  });

  ciDrainTest("writes PR copy for continued work only from the approved artifact", async ({ create }) => {
    const ci = await create([ticket(1)], { split: true, prWriter: true });
    const first = await ci.start();
    expect(ci.takeCalls(), last(first).job("settle").log).toEqual(["implement 1", "review 1", "pr-writer 1"]);

    // A restacked pull request that is approved as it is keeps its description, a person's edits included.
    ci.github.mutatePull(ci.pullOf(1), { body: ci.github.pull(ci.pullOf(1)).body.replace("Part 1 was missing.", "Sam asked for part 1.") });
    await ci.project.pushAsPerson("main", "other.txt", "new work\n");
    const restacked = last(await ci.start());
    expect(ci.takeCalls()).toEqual(["review 1"]);
    expect(restacked.artifacts).toEqual(expect.arrayContaining(["engineer-approved", "engineer-output"]));
    expect(restacked.job("publish").result, restacked.job("publish").log).toBe("success");
    const { body } = ci.github.pull(ci.pullOf(1));
    expect(body).toContain("Sam asked for part 1.");
    expect(body).toContain(`Reviewed head commit: \`${await ci.project.remoteTip("factory/issue-1")}\``);

    // A change request that is never answered well enough.
    const published = await ci.project.remoteTip("factory/issue-1");
    ci.github.addReview(ci.pullOf(1), { id: 501, state: "CHANGES_REQUESTED", body: "Please name the unit." });
    ci.reviewer(1, ...Array<"reject">(12).fill("reject"));
    const rejected = last(await ci.start());
    expect(ci.takeCalls()).not.toContain("pr-writer 1");
    expect(rejected.artifacts).not.toContain("engineer-approved");
    expect(rejected.job("publish").result).toBe("skipped");
    expect(await ci.project.remoteTip("factory/issue-1")).toBe(published);
  });
});
