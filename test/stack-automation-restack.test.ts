/** Cascading restack recovery and stale approvals, end to end. */
import { describe, expect } from "vitest";
import { mergeOnGitHub, rebaseLikeGitHub } from "./helpers/github-merge.ts";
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

/** Merges the bottom PR of a stack of three. GitHub then retargets and rebases the PRs above it by itself. */
const mergeBottom = async (s: StackProject): Promise<string> => {
  const oldMiddle = await s.tip(2);
  const trunk = await mergeOnGitHub(s.project, "factory/issue-1", "squash");
  s.github.markMerged(s.pullOf(1));
  s.github.closeIssue(1);
  await s.github.client.request("PATCH", `https://api.github.com/repos/example-org/example-repo/pulls/${s.pullOf(2)}`, { base: "main" });
  await rebaseLikeGitHub(s.project, "factory/issue-2", "factory/issue-1", "main");
  await rebaseLikeGitHub(s.project, "factory/issue-3", oldMiddle, "factory/issue-2");
  return trunk;
};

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

  stackTest("keeps a person's description after a restack, and writes it again once a fix runs", async ({ create }) => {
    const s = await create([ticket(1)], {}, { prCopyMode: "llm" });
    await s.run();
    expect(s.takeCalls()).toEqual(["implement 1", "review 1", "pr-writer 1"]);
    const pull = s.pullOf(1);
    const edited = (): string => s.github.pull(pull).body.replace("Part 1 was missing.", "Part 1 was missing, and Sam asked for it.");
    s.github.mutatePull(pull, { title: "Sam's title", body: edited() });
    const oldHead = await s.tip(1);

    await s.project.pushAsPerson("main", "other.txt", "new work\n");
    // The approval check fails once, so the engine also publishes from its saved checkpoint.
    s.github.failNextMutation("/check-runs", 500);
    await s.run();

    expect(s.takeCalls()).toEqual(["review 1"]);
    const head = await s.tip(1);
    const { body } = s.github.pull(pull);
    expect(body).toContain("Part 1 was missing, and Sam asked for it.");
    expect(body).toContain("- Part 1 is now available.");
    expect(body).toContain("- Not checked: manual verification steps.");
    expect(body).toContain(`(verified on \`${head.slice(0, 7)}\``);
    expect(body).toContain(`Reviewed head commit: \`${head}\``);
    expect(body).not.toContain(oldHead.slice(0, 7));
    const patches = () => s.github.mutations.filter((request) => request.method === "PATCH" && request.url.endsWith(`/pulls/${pull}`));
    expect(patches().at(-1)?.body).toMatchObject({ title: "Sam's title" });

    await s.project.pushAsPerson("main", "other.txt", "more work\n");
    s.reviewer(1, "reject", "approve");
    await s.run();

    expect(s.takeCalls()).toEqual(["review 1", "fix 1", "review 1", "pr-writer 1"]);
    expect(s.github.pull(pull).body).not.toContain("Sam asked for it");
    expect(patches().at(-1)?.body).toMatchObject({ title: "Deliver part 1 (#1)" });
  });

  stackTest("writes the description when a handed-back branch has no pull request yet", async ({ create }) => {
    const s = await create([ticket(1)], {}, { prCopyMode: "llm", maxFixCycles: 1 });
    s.reviewer(1, "reject", "reject");
    await s.run();
    expect(s.github.labels(1)).toContain("factory:blocked");
    s.takeCalls();

    await s.project.pushAsPerson("factory/issue-1", "note.txt", "By hand\n");
    s.github.removeLabel(1, "factory:blocked");
    await s.run();

    expect(s.takeCalls()).toEqual(["review 1", "pr-writer 1"]);
    expect(s.github.pull(s.pullOf(1)).body).toContain("Part 1 was missing.");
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

  stackTest("carries on by itself after GitHub merged the bottom PR and rebased the rest, and reviews both again", async ({ create }) => {
    const s = await deliveredStack(create);
    const trunk = await mergeBottom(s);
    const rebased = [await s.tip(2), await s.tip(3)];

    const result = await s.run();

    expect(result).toMatchObject({ stop: "idle", parked: [] });
    expect(result.restacks.map((step) => [step.ticketId, step.status])).toEqual([["2", "restacked"], ["3", "restacked"]]);
    expect(s.takeCalls()).toEqual(["review 2", "review 3"]);
    expect(await s.subjects(2, trunk)).toEqual(["Build part 2", "Start factory work on #2"]);
    expect(await s.subjects(3, await s.tip(2))).toEqual(["Build part 3", "Start factory work on #3"]);
    for (const [index, issue] of [2, 3].entries()) {
      expect(approvalsOn(s, rebased[index] ?? "")).toEqual([]);
      expect(approvalsOn(s, await s.tip(issue))).toHaveLength(1);
      expect(s.github.labels(issue)).toContain("factory:awaiting-human");
    }

    // The next merge works the same way, because the restack saved the heads it pushed.
    const next = await mergeOnGitHub(s.project, "factory/issue-2", "merge");
    s.github.markMerged(s.pullOf(2));
    s.github.closeIssue(2);
    await rebaseLikeGitHub(s.project, "factory/issue-3", "factory/issue-2", "main");
    expect(await s.run()).toMatchObject({ stop: "idle", parked: [] });
    expect(s.takeCalls()).toEqual(["review 3"]);
    expect(await s.subjects(3, next)).toEqual(["Build part 3", "Start factory work on #3"]);
  });

  stackTest("blocks a PR that a person changed after GitHub rebased it, and leaves the PR above it alone", async ({ create }) => {
    const s = await deliveredStack(create);
    await mergeBottom(s);
    const tip = await s.project.pushAsPerson("factory/issue-2", "extra.txt", "By hand\n");
    const above = await s.tip(3);

    const result = await s.run();

    expect(result.parked).toMatchObject([{ ticketId: "2", reason: { code: "restack-refused" } }]);
    expect(s.takeCalls()).toEqual([]);
    expect([await s.tip(2), await s.tip(3)]).toEqual([tip, above]);
  });

  stackTest("still knows which commits a change request was about after GitHub rebased them", async ({ create }) => {
    const s = await deliveredStack(create);
    s.github.addReview(s.pullOf(2), { id: 501, state: "CHANGES_REQUESTED", body: "Please name the unit." });
    await mergeBottom(s);

    await s.run();

    // The branch did not change since the review, so the fix comes first instead of another look.
    expect(s.takeCalls().slice(0, 2)).toEqual(["fix 2", "review 2"]);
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
