import { describe, expect, it } from "vitest";
import {
  IMPLEMENTER_BEHAVIOURS,
  SIMULATED_BLOCK_REASON,
  simulatedImplementerScript,
} from "../src/core/simulated-implementer.ts";
import { COMPLETE_SIGNAL, blockedSignal } from "../src/core/implement-outcome.ts";
import { SIMULATION_REPORT } from "../src/core/simulated-clients.ts";

describe("simulatedImplementerScript", () => {
  it("generates scripts across all behaviours verifying prompt integrity and emitting isolation reports", () => {
    for (const behaviour of IMPLEMENTER_BEHAVIOURS) {
      const script = simulatedImplementerScript({
        harness: "claude-code",
        modelId: "claude-opus-5-5",
        behaviour,
        title: "Add greeting command",
        skillsCommit: "0".repeat(40),
        env: { ANTHROPIC_API_KEY: "dummy-key" },
      });
      expect(script).toContain(SIMULATION_REPORT);
      expect(script).toContain("<ticket-title>Add greeting command</ticket-title>");
      expect(script).toContain("Pinned skill: implement");
      expect(script).toContain("Pinned skill: tdd");
    }

    const both = simulatedImplementerScript({
      harness: "claude-code",
      modelId: "claude-opus-5-5",
      behaviour: "blocked-and-complete",
      title: "Add greeting command",
      skillsCommit: "0".repeat(40),
      env: { ANTHROPIC_API_KEY: "dummy-key" },
    });
    expect(both).toContain(COMPLETE_SIGNAL);
    expect(both).toContain(blockedSignal(SIMULATED_BLOCK_REASON));
  });
});
