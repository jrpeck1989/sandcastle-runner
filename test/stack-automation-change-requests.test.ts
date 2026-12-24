/** Formal CHANGES_REQUESTED reviews, their separate budgets, and handback, end to end. */
import { describe, expect } from "vitest";
import { stackTest, ticket, type Create, type StackProject } from "./helpers/stack-project.ts";

/** One PR, approved and awaiting a human. */
const delivered = async (create: Create, stackConfig: Readonly<Record<string, unknown>> = {}): Promise<StackProject> => {
  const created = await create([ticket(1)], stackConfig);
  await created.run();
  created.takeCalls();
  return created;
};

const lastHandover = (s: StackProject): string => s.github.commentsOn(1).at(-1) ?? "";

describe.concurrent("stack automation: formal change requests", { timeout: 60_000 }, () => {
  stackTest("fixes what the reviewer asked for, has it reviewed, and returns the PR to the human", async ({ create }) => {
    const s = await delivered(create);
    s.github.addReview(s.pullOf(1), {
      id: 700,
      state: "CHANGES_REQUESTED",
      body: "Please say hello in French too.",
      comments: [{ path: "part-1.txt", line: 1, body: "This line is too short." }],
    });

    expect(await s.run()).toMatchObject({ stop: "idle", runs: [{ ticketId: "1", outcome: "published", fixCyclesRun: 1 }] });

    expect(s.takeCalls()).toEqual(["fix 1", "review 1"]);
    const fixPrompt = s.calls.find((call) => call.mode === "fix")?.prompt ?? "";
    expect(fixPrompt).toContain("HR-700-1");
    expect(fixPrompt).toContain("Please say hello in French too.");
    expect(fixPrompt).toContain("This line is too short.");
    expect(s.github.labels(1)).toContain("factory:awaiting-human");
    // The review still stands on GitHub until its author re-reviews, and must not be worked on twice.
    expect(await s.run()).toMatchObject({ stop: "idle", runs: [] });
  });

  stackTest("ignores ordinary comments, plain review comments, and people without write access", async ({ create }) => {
    const s = await delivered(create);
    const pull = s.pullOf(1);
    s.github.addPullComment(pull, "maintainer", "Please change everything.");
    s.github.addReview(pull, { id: 701, state: "COMMENTED", body: "Please change this." });
    s.github.addReview(pull, { id: 702, state: "CHANGES_REQUESTED", association: "NONE", login: "stranger", body: "Change it." });
    s.github.addReview(pull, { id: 703, state: "CHANGES_REQUESTED", type: "Bot", login: "some-bot", body: "Change it." });

    expect(await s.run()).toMatchObject({ stop: "idle", runs: [] });
    expect(s.takeCalls()).toEqual([]);
  });

  stackTest("parks with a clear handover after the request's own budget, and a new review gets a new budget", async ({ create }) => {
    const s = await delivered(create, { maxChangeRequestFixCycles: 1 });
    s.github.addReview(s.pullOf(1), { id: 710, state: "CHANGES_REQUESTED", body: "Say hello in French." });
    s.reviewer(1, "reject");

    expect(await s.run()).toMatchObject({ runs: [{ outcome: "blocked", reasons: [{ code: "change-request-exhausted" }] }] });
    expect(s.takeCalls()).toEqual(["fix 1", "review 1"]);
    expect(s.github.labels(1)).toContain("factory:blocked");
    expect(lastHandover(s)).toContain("change-request-exhausted");
    expect(lastHandover(s)).toContain("formal change request 710");
    expect(lastHandover(s)).toContain("HR-710-1");
    expect(lastHandover(s)).toContain("does not reset this budget");

    // The same person replaces the request with a new formal review, then hands the ticket back.
    s.github.addReview(s.pullOf(1), { id: 711, state: "CHANGES_REQUESTED", body: "Say hello in Welsh instead." });
    s.github.removeLabel(1, "factory:blocked");
    expect(await s.run()).toMatchObject({ runs: [{ outcome: "published", fixCyclesRun: 1 }] });
    expect(s.takeCalls()).toEqual(["fix 1", "review 1"]);
  });

  stackTest("counts a fix cycle even when the fix agent's sandbox crashes", async ({ create }) => {
    const s = await delivered(create, { maxChangeRequestFixCycles: 1 });
    s.github.addReview(s.pullOf(1), { id: 720, state: "CHANGES_REQUESTED", body: "Say hello in French." });
    s.breakSandboxOnce("fix");
    expect(await s.run()).toMatchObject({ stop: "host-fault" });
    s.takeCalls();

    s.github.removeLabel(1, "factory:blocked");
    expect(await s.run()).toMatchObject({ runs: [{ outcome: "blocked", reasons: [{ code: "change-request-exhausted" }] }] });
    expect(s.takeCalls()).toEqual([]);
  });

  stackTest("looks before fixing when the branch moved after the review", async ({ create }) => {
    const s = await delivered(create);
    s.github.addReview(s.pullOf(1), { id: 730, state: "CHANGES_REQUESTED", body: "Say hello in French." });
    await s.project.pushAsPerson("factory/issue-1", "french.txt", "bonjour\n");

    expect(await s.run()).toMatchObject({ runs: [{ outcome: "published", fixCyclesRun: 0 }] });
    expect(s.takeCalls()).toEqual(["review 1"]);
    expect(s.calls.at(-1)?.prompt).toContain("HR-730-1");
  });

  stackTest("asks for details when a change request has no text", async ({ create }) => {
    const s = await delivered(create);
    s.github.addReview(s.pullOf(1), { id: 740, state: "CHANGES_REQUESTED" });

    expect(await s.run()).toMatchObject({ parked: [{ ticketId: "1", reason: { code: "change-request-empty" } }], runs: [] });
    expect(s.takeCalls()).toEqual([]);
    expect(lastHandover(s)).toContain("has no text");
  });

  stackTest("answers a request on a lower PR before anything above it", async ({ create }) => {
    const s = await create([ticket(1), ticket(2, { blockedBy: [1] })]);
    await s.run();
    s.takeCalls();
    s.github.addReview(s.pullOf(2), { id: 750, state: "CHANGES_REQUESTED", body: "Change the top." });
    s.github.addReview(s.pullOf(1), { id: 751, state: "CHANGES_REQUESTED", body: "Change the bottom." });

    expect(await s.run()).toMatchObject({ stop: "idle" });
    expect(s.takeCalls()).toEqual(["fix 1", "review 1", "fix 2", "review 2"]);
    expect(await s.subjects(2, await s.tip(1))).toEqual(["Fix part 2", "Build part 2", "Start factory work on #2"]);
  });

  stackTest("re-reviews a moved lower PR before answering a request above it", async ({ create }) => {
    const s = await create([ticket(1), ticket(2, { blockedBy: [1] })]);
    await s.run();
    s.takeCalls();
    s.github.addReview(s.pullOf(2), { id: 760, state: "CHANGES_REQUESTED", body: "Change the top." });
    await s.project.pushAsPerson("main", "trunk.txt", "unrelated\n");

    await s.run();
    expect(s.takeCalls()).toEqual(["review 1", "fix 2", "review 2"]);
  });

  stackTest("does not ping people again when the handover repeats a reviewer's words", async ({ create }) => {
    const s = await delivered(create, { maxChangeRequestFixCycles: 1 });
    s.github.addReview(s.pullOf(1), { id: 770, state: "CHANGES_REQUESTED", body: "Ask @some-person about the wording." });
    s.reviewer(1, "reject");

    await s.run();
    expect(lastHandover(s)).toContain("some-person about the wording");
    expect(lastHandover(s)).not.toContain("@some-person");
  });

  stackTest("repairs failing CI checks before new stack work, after any formal change request", async ({ create }) => {
    const s = await create([ticket(1), ticket(2), ticket(3)], { maxTicketsPerDrain: 2 });
    await s.run();
    s.takeCalls();
    // PR #1 has a failing CI check; PR #2 has a formal change request; ticket #3 is queued new work.
    s.github.addCheckRun(s.pullOf(1), { name: "ci/test", conclusion: "failure" });
    s.github.addReview(s.pullOf(2), { id: 780, state: "CHANGES_REQUESTED", body: "Rename the helper." });

    const repaired = await s.run();
    expect(repaired.runs.map((run) => run.ticketId)).toEqual(["2", "1"]);
    expect(s.takeCalls()).toEqual(["fix 2", "review 2", "fix 1", "review 1"]);
    const fixPrompts = s.calls.filter((call) => call.mode === "fix").map((call) => call.prompt);
    expect(fixPrompts.at(-1)).toContain("ci/test");
    expect(s.github.labels(1)).toContain("factory:awaiting-human");
    expect(s.github.labels(2)).toContain("factory:awaiting-human");

    // Once repairs settle, the next pass starts new stack work (ticket #3).
    const next = await s.run();
    expect(next.runs.map((run) => run.ticketId)).toEqual(["3"]);
  });
});

describe.concurrent("stack automation: human handback", { timeout: 60_000 }, () => {
  stackTest("does not reset an exhausted change-request budget, then accepts the human's own fix", async ({ create }) => {
    const s = await delivered(create, { maxChangeRequestFixCycles: 1 });
    s.github.addReview(s.pullOf(1), { id: 800, state: "CHANGES_REQUESTED", body: "Say hello in French." });
    s.reviewer(1, "reject");
    await s.run();
    s.takeCalls();

    s.github.removeLabel(1, "factory:blocked");
    expect(await s.run()).toMatchObject({ runs: [], parked: [{ ticketId: "1", reason: { code: "change-request-exhausted" } }] });
    expect(s.takeCalls()).toEqual([]);
    expect(s.github.labels(1)).toContain("factory:blocked");
    expect(lastHandover(s)).toContain("HR-800-1");

    await s.project.pushAsPerson("factory/issue-1", "french.txt", "bonjour\n");
    s.github.removeLabel(1, "factory:blocked");
    expect(await s.run()).toMatchObject({ stop: "idle", runs: [{ outcome: "published" }] });
    expect(s.takeCalls()).toEqual(["review 1"]);
    expect(s.github.labels(1)).toContain("factory:awaiting-human");
  });

  stackTest("gives no new fix cycle when the human's change does not satisfy the reviewer either", async ({ create }) => {
    const s = await delivered(create, { maxChangeRequestFixCycles: 1 });
    s.github.addReview(s.pullOf(1), { id: 810, state: "CHANGES_REQUESTED", body: "Say hello in French." });
    s.reviewer(1, "reject", "reject");
    await s.run();
    s.takeCalls();

    await s.project.pushAsPerson("factory/issue-1", "french.txt", "bonjour?\n");
    s.github.removeLabel(1, "factory:blocked");
    expect(await s.run()).toMatchObject({ runs: [{ outcome: "blocked", reasons: [{ code: "change-request-exhausted" }] }] });
    expect(s.takeCalls()).toEqual(["review 1"]);
  });

  stackTest("keeps the ordinary review budget spent across a handback, even when trunk moved meanwhile", async ({ create }) => {
    const s = await create([ticket(1)], {}, { maxFixCycles: 1 });
    s.reviewer(1, "reject", "reject");
    expect(await s.run()).toMatchObject({ runs: [{ outcome: "blocked", reasons: [{ code: "review-exhausted" }] }] });
    expect(s.takeCalls()).toEqual(["implement 1", "review 1", "fix 1", "review 1"]);

    // A moved trunk makes the runner rebase the branch, which is not the human's answer to the findings.
    await s.project.pushAsPerson("main", "trunk.txt", "unrelated\n");
    s.github.removeLabel(1, "factory:blocked");
    expect(await s.run()).toMatchObject({ runs: [], parked: [{ reason: { code: "review-exhausted" } }] });
    expect(s.takeCalls()).toEqual([]);

    await s.project.pushAsPerson("factory/issue-1", "by-hand.txt", "fixed by hand\n");
    s.github.removeLabel(1, "factory:blocked");
    expect(await s.run()).toMatchObject({ runs: [{ outcome: "published" }] });
    expect(s.takeCalls()).toEqual(["review 1"]);
  });

  stackTest("only restores the label when an approved PR is handed back unchanged", async ({ create }) => {
    const s = await delivered(create);
    s.github.removeLabel(1, "factory:awaiting-human");

    expect(await s.run()).toMatchObject({ stop: "idle", runs: [{ outcome: "published" }] });
    expect(s.takeCalls()).toEqual([]);
    expect(s.github.labels(1)).toContain("factory:awaiting-human");
  });

  stackTest("refuses to guess when a budget record is damaged", async ({ create }) => {
    const s = await delivered(create);
    s.github.addReview(s.pullOf(1), { id: 820, state: "CHANGES_REQUESTED", body: "Say hello in French." });
    const { readdirSync, writeFileSync } = await import("node:fs");
    const dir = `${s.project.root}/state`;
    const file = readdirSync(dir).find((name) => name.endsWith(".repair.json")) ?? "missing";
    writeFileSync(`${dir}/${file}`, '{"schemaVersion":1}');

    const result = await s.run();
    expect(result).toMatchObject({ stop: "host-fault", runs: [] });
    expect(result.detail).toContain("repositoryId");
    expect(s.takeCalls()).toEqual([]);
  });
});
