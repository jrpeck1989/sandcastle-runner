/** Cascading restack recovery and stale approvals, end to end. */
import { describe, expect } from "vitest";
import { stackTest, ticket, type Create, type StackProject } from "./helpers/stack-project.ts";

/** Three stacked PRs, all approved and awaiting a human. */
const deliveredStack = async (create: Create): Promise<StackProject> => {
  const created = await create([ticket(1), ticket(2, { blockedBy: [1] }), ticket(3, { blockedBy: [2] })]);
  await created.run();
  created.takeCalls();
  return created;
};

const approvalsOn = (project: StackProject, headSha: string): readonly string[] =>
  project.github.mutations
    .filter((request) => request.url.endsWith("/check-runs"))
    .map((request) => request.body as { readonly head_sha: string; readonly external_id: string })
    .filter((check) => check.head_sha === headSha)
    .map((check) => check.external_id);

describe.concurrent("stack automation: restack recovery", { timeout: 60_000 }, () => {
  stackTest("moves every child, parents first, when a parent advances, and reviews each one again", async ({ create }) => {
    const s = await deliveredStack(create);
    const oldTips = [await s.tip(2), await s.tip(3)];
    const parentTip = await s.project.pushAsPerson("factory/issue-1", "note.txt", "A maintainer's edit\n");

    const result = await s.run();

    expect(result.restacks.map((step) => [step.ticketId, step.status])).toEqual([["2", "restacked"], ["3", "restacked"]]);
    expect(await s.subjects(2, parentTip)).toEqual(["Build part 2", "Start factory work on #2"]);
    expect(await s.subjects(3, await s.tip(2))).toEqual(["Build part 3", "Start factory work on #3"]);
    // No implementer or fixer ran: the moved commits were only reviewed again.
    expect(s.takeCalls()).toEqual(["review 2", "review 3"]);
    for (const [issue, below, oldTip] of [[2, 1, oldTips[0]], [3, 2, oldTips[1]]] as const) {
      const head = await s.tip(issue);
      expect(head).not.toBe(oldTip);
      expect(approvalsOn(s, head)).toEqual([`pr-${s.pullOf(issue)}:${await s.tip(below)}`]);
      expect(s.github.labels(issue)).toContain("factory:awaiting-human");
    }
  });

  stackTest("moves the stack onto trunk after its bottom PR is squash-merged", async ({ create }) => {
    const s = await deliveredStack(create);
    const trunk = await s.project.pushAsPerson("main", "part-1.txt", "implement 1\n");
    s.github.markMerged(s.pullOf(1));
    s.github.closeIssue(1);

    await s.run();

    expect(s.github.pull(s.pullOf(2))).toMatchObject({ baseRef: "main", baseSha: trunk, state: "open" });
    expect(await s.subjects(2, trunk)).toEqual(["Build part 2", "Start factory work on #2"]);
    expect(s.github.pull(s.pullOf(3))).toMatchObject({ baseRef: "factory/issue-2", baseSha: await s.tip(2) });
    // GitHub keeps merged PRs in their stack, so the same stack is still in use.
    expect(s.github.stackMembers()).toEqual([{ number: 1, pulls: [s.pullOf(1), s.pullOf(2), s.pullOf(3)] }]);
  });

  stackTest("drops the old approval even when the new review cannot run", async ({ create }) => {
    const s = await deliveredStack(create);
    await s.project.pushAsPerson("factory/issue-1", "note.txt", "A maintainer's edit\n");
    s.breakSandboxOnce("review");

    expect(await s.run()).toMatchObject({ stop: "host-fault" });
    expect(approvalsOn(s, await s.tip(2))).toEqual([]);
    expect(approvalsOn(s, await s.tip(3))).toEqual([]);
    expect(s.github.labels(2)).toContain("factory:blocked");
  });

  stackTest("stops at a conflict, keeps every commit, and parks only the PR that conflicts", async ({ create }) => {
    const s = await deliveredStack(create);
    const tips = [await s.tip(2), await s.tip(3)];
    await s.project.pushAsPerson("factory/issue-1", "part-2.txt", "The parent now owns this file\n");

    const result = await s.run();

    expect(result.restacks).toMatchObject([{ ticketId: "2", status: "conflict", tip: tips[0] }]);
    expect([await s.tip(2), await s.tip(3)]).toEqual(tips);
    expect(s.github.labels(2)).toContain("factory:blocked");
    expect(s.github.labels(3)).not.toContain("factory:blocked");
    const handover = s.github.commentsOn(2).at(-1) ?? "";
    expect(handover).toContain("restack-conflict");
    expect(handover).toContain("part-2.txt");
    expect(s.takeCalls()).toEqual([]);

    // Still parked: another pass changes nothing and posts nothing.
    const writes = s.github.mutations.length;
    expect(await s.run()).toMatchObject({ stop: "idle", restacks: [] });
    expect(s.github.mutations.length).toBe(writes);
  });

  stackTest("recovers once a human resolves the conflict and hands the PR back", async ({ create }) => {
    const s = await deliveredStack(create);
    const parentTip = await s.project.pushAsPerson("factory/issue-1", "part-2.txt", "The parent now owns this file\n");
    await s.run();
    await s.project.gitAsPerson(["fetch", "--quiet", "origin"]);
    await s.project.gitAsPerson(["checkout", "--quiet", "-B", "resolve", parentTip]);
    await s.project.gitAsPerson(["commit", "--quiet", "--allow-empty", "-m", "Build part 2 elsewhere"]);
    await s.project.gitAsPerson(["push", "--quiet", "--force", "origin", "resolve:factory/issue-2"]);
    await s.project.pushAsPerson("factory/issue-2", "part-2b.txt", "Resolved by hand\n");
    s.github.removeLabel(2, "factory:blocked");

    expect(await s.run()).toMatchObject({ stop: "idle" });
    expect(s.takeCalls()).toEqual(["review 2", "review 3"]);
    expect(s.github.labels(2)).toContain("factory:awaiting-human");
    expect((await s.subjects(2, parentTip))[0]).toBe("Change part-2b.txt by hand");
  });

  stackTest("leaves a PR alone when a human took its ticket out of the queue", async ({ create }) => {
    const s = await deliveredStack(create);
    const tip = await s.tip(2);
    s.github.removeLabel(2, "factory:run");
    await s.project.pushAsPerson("factory/issue-1", "note.txt", "A maintainer's edit\n");

    expect(await s.run()).toMatchObject({ restacks: [], runs: [] });
    expect(await s.tip(2)).toBe(tip);
  });

  stackTest("does not move a child onto a parent that is still parked for a human", async ({ create }) => {
    const s = await deliveredStack(create);
    const tip = await s.tip(2);
    await s.github.client.request("POST", "https://api.github.com/repos/example-org/example-repo/issues/1/labels", {
      labels: ["factory:blocked"],
    });
    s.github.removeLabel(1, "factory:awaiting-human");
    await s.project.pushAsPerson("factory/issue-1", "note.txt", "Half-finished work\n");

    expect(await s.run()).toMatchObject({ stop: "idle", restacks: [], runs: [] });
    expect(await s.tip(2)).toBe(tip);
  });
});
