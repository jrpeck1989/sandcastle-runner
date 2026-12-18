/** Opt-in, queue draining, native stack registration and caps, end to end. */
import { describe, expect } from "vitest";
import { stackTest, ticket } from "./helpers/stack-project.ts";

describe.concurrent("stack automation: opt-in and draining", { timeout: 60_000 }, () => {
  stackTest.for(["branch", "none"])("does no I/O at all when stack.mode is %s", async (mode, { create }) => {
    const stack = await create([ticket(1)], { mode });

    expect(await stack.runRaw()).toEqual({ status: "disabled" });
    expect(stack.github.requests).toEqual([]);
    expect(stack.calls).toEqual([]);
  });

  stackTest("drains a dependency chain into one native stack, skips blocked work, and never merges", async ({ create }) => {
    const stack = await create([
      ticket(1, { labels: ["ready-for-agent", "factory:run", "factory:blocked"] }),
      ticket(2),
      ticket(3, { blockedBy: [2] }),
      ticket(4, { blockedBy: [1] }),
    ]);

    const result = await stack.run();

    expect(result).toMatchObject({ stop: "idle", stacks: [{ status: "created", pulls: [stack.pullOf(2), stack.pullOf(3)] }] });
    expect(result.runs.map((run) => [run.ticketId, run.outcome])).toEqual([["2", "published"], ["3", "published"]]);
    expect(stack.github.pull(stack.pullOf(3))).toMatchObject({ state: "open", merged: false, baseRef: "factory/issue-2" });
    expect(stack.github.labels(3)).toContain("factory:awaiting-human");
    expect(stack.github.labels(1)).toContain("factory:blocked");
    expect(stack.github.mutations.filter((request) => /merge/.test(request.url))).toEqual([]);
  });

  stackTest("stops at maxTicketsPerDrain and picks up where it left off on the next pass", async ({ create }) => {
    const stack = await create([ticket(1), ticket(2), ticket(3)], { maxTicketsPerDrain: 2 });

    expect(await stack.run()).toMatchObject({ stop: "limit-reached", runs: [{ ticketId: "1" }, { ticketId: "2" }] });
    expect(await stack.run()).toMatchObject({ stop: "idle", runs: [{ ticketId: "3" }] });
  });

  stackTest("runs one ticket per pass when autoDrain is off", async ({ create }) => {
    const stack = await create([ticket(1), ticket(2)], { autoDrain: false });

    expect(await stack.run()).toMatchObject({ stop: "limit-reached", runs: [{ ticketId: "1", outcome: "published" }] });
  });

  stackTest("holds new work at maxStacks and maxPullsPerStack", async ({ create }) => {
    const stack = await create(
      [ticket(1), ticket(2, { blockedBy: [1] }), ticket(3, { blockedBy: [2] }), ticket(4), ticket(5)],
      { maxStacks: 2, maxPullsPerStack: 2 },
    );

    const result = await stack.run();

    expect(result.stop).toBe("idle");
    expect(result.runs.map((run) => run.ticketId)).toEqual(["1", "2", "4"]);
    expect(stack.github.stackMembers()).toEqual([{ number: 1, pulls: [stack.pullOf(1), stack.pullOf(2)] }]);
  });

  stackTest("continues with the next ticket when one blocks", async ({ create }) => {
    const stack = await create([ticket(1), ticket(2, { blockedBy: [1] }), ticket(3)]);
    stack.reviewer(1, "reject", "reject", "reject", "reject");

    const result = await stack.run();

    expect(result.runs.map((run) => [run.ticketId, run.outcome])).toEqual([["1", "blocked"], ["3", "published"]]);
    expect(stack.github.labels(1)).toContain("factory:blocked");
  });

  stackTest("stops the drain on a host fault instead of failing every ticket", async ({ create }) => {
    const stack = await create([ticket(1), ticket(2)]);
    stack.breakSandboxOnce("implement");

    expect(await stack.run()).toMatchObject({ stop: "host-fault", runs: [{ ticketId: "1", outcome: "blocked" }] });
    expect(stack.takeCalls()).toEqual(["implement 1"]);
  });

  stackTest("does nothing while another run owns a ticket", async ({ create }) => {
    const stack = await create([ticket(1, { labels: ["ready-for-agent", "factory:run", "factory:fixing"] }), ticket(2)]);

    expect(await stack.run()).toMatchObject({ stop: "ticket-active", runs: [] });
    expect(stack.github.mutations).toEqual([]);
  });
});
