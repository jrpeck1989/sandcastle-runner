import { describe, expect, it } from "vitest";
import { createSimulatedFactory, runImplementScenario } from "../src/adapters/simulated-factory.ts";
import {
  IMPLEMENT_SCENARIOS,
  SIMULATED_ISSUE_ID,
  SIMULATED_REPO,
  parseImplementScenario,
  renderImplementSummary,
  simulatedQueue,
} from "../src/core/implement-scenarios.ts";

describe("end-to-end delivery simulation scenarios (real temp git repos, zero secrets)", () => {
  it("parses built-in scenario names and rejects unknown ones", () => {
    expect(parseImplementScenario(undefined)).toBe("success");
    expect(parseImplementScenario("blocked-precedence")).toBe("blocked-precedence");
    expect(() => parseImplementScenario("nonexistent")).toThrow(/Unknown simulation scenario/);
    expect(IMPLEMENT_SCENARIOS.length).toBeGreaterThanOrEqual(8);
  });

  for (const scenario of IMPLEMENT_SCENARIOS) {
    it(`plays scenario "${scenario}" and matches all expectations`, async () => {
      const played = await runImplementScenario({ scenario, keep: false });
      expect(played.check.mismatches).toEqual([]);
      expect(played.check.matched).toBe(true);

      const markdown = renderImplementSummary({
        scenario: played.scenario,
        plan: played.plan,
        steps: played.steps,
        observed: played.observed,
        check: played.check,
        keptAt: played.keptAt,
        secrets: ["dummy-simulated-claude-code-credential"],
      });
      expect(markdown).toContain("behaved as expected");
      expect(markdown).not.toContain("dummy-simulated-claude-code-credential");
    }, 15_000);
  }

  it("preserves partial commits under a unique non-force recovery ref on history-rewrite without polluting main", async () => {
    const factory = await createSimulatedFactory({
      repo: SIMULATED_REPO,
      tickets: simulatedQueue(),
    });
    try {
      const mainBefore = await factory.project.remoteTip("main");
      const result = await factory.run({
        ticketId: SIMULATED_ISSUE_ID,
        behaviour: "history-rewrite",
      });

      expect(result.outcome).toBe("blocked");
      if (result.outcome !== "blocked") return;
      expect(result.reasons.map((r) => r.code)).toContain("history-rewritten");
      expect(result.recoveryRef).toBeDefined();
      const recoveryRef = result.recoveryRef ?? "";
      expect(recoveryRef).toContain("factory/recovery/");
      // Default branch is untouched.
      expect(await factory.project.remoteTip("main")).toBe(mainBefore);
      // Handover comment mentions the recovery ref.
      const comments = factory.tracker.posted(SIMULATED_ISSUE_ID);
      expect(comments).toHaveLength(1);
      expect(comments[0]).toContain(recoveryRef);
    } finally {
      factory.cleanup();
    }
  }, 15_000);

  it("supports parameterised stacked base branches on a real git remote", async () => {
    const factory = await createSimulatedFactory({
      repo: SIMULATED_REPO,
      tickets: simulatedQueue(),
    });
    try {
      const stackedSha = await factory.project.pushAsPerson(
        "factory/issue-6",
        "stacked-helper.sh",
        "#!/bin/sh\necho stacked\n",
      );
      const result = await factory.run({
        ticketId: SIMULATED_ISSUE_ID,
        behaviour: "complete",
        baseOverride: { branch: "factory/issue-6", sha: stackedSha },
      });

      expect(result.outcome).toBe("ready-for-review");
      if (result.outcome !== "ready-for-review") return;
      expect(result.base).toEqual({ branch: "factory/issue-6", sha: stackedSha });
      const commits = await factory.project.remoteLog("factory/issue-7", stackedSha);
      expect(commits).toHaveLength(3);
    } finally {
      factory.cleanup();
    }
  }, 15_000);
});
