import { describe, expect, it } from "vitest";
import { summariseUsage, type UsageRecord } from "../src/core/usage-summary.ts";

const records: readonly UsageRecord[] = [
  {
    stage: "implement",
    harness: "claude-code",
    modelId: "claude-opus-5-5",
    usage: {
      inputTokens: 1000,
      outputTokens: 400,
      cacheReadInputTokens: 200,
      cacheCreationInputTokens: 50,
      totalTokens: 1650,
      reportedCostUsd: 0.1,
    },
  },
  {
    stage: "review",
    harness: "codex",
    modelId: "gpt-5.2-codex",
    usage: {
      inputTokens: 500,
      outputTokens: 120,
      cacheReadInputTokens: 100,
      cacheCreationInputTokens: 0,
      reasoningTokens: 30,
      totalTokens: 750,
    },
  },
  {
    stage: "fix",
    harness: "claude-code",
    modelId: "claude-opus-5-5",
    usage: {
      inputTokens: 400,
      outputTokens: 100,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      totalTokens: 500,
      reportedCostUsd: 0.2,
    },
  },
];

describe("run usage summary", () => {
  it("adds up tokens and cost per harness without floating-point drift", () => {
    const summary = summariseUsage(records);
    expect(summary.byHarness).toEqual([
      {
        harness: "claude-code",
        models: ["claude-opus-5-5"],
        invocations: 2,
        invocationsWithoutUsage: 0,
        inputTokens: 1400,
        outputTokens: 500,
        cacheReadInputTokens: 200,
        cacheCreationInputTokens: 50,
        reasoningTokens: 0,
        totalTokens: 2150,
        reportedCostUsd: 0.3,
        costComplete: true,
      },
      {
        harness: "codex",
        models: ["gpt-5.2-codex"],
        invocations: 1,
        invocationsWithoutUsage: 0,
        inputTokens: 500,
        outputTokens: 120,
        cacheReadInputTokens: 100,
        cacheCreationInputTokens: 0,
        reasoningTokens: 30,
        totalTokens: 750,
        reportedCostUsd: null,
        costComplete: false,
      },
    ]);
  });

  it("marks the run's cost as partial when one harness reports no price", () => {
    expect(summariseUsage(records).totals).toMatchObject({
      invocations: 3,
      totalTokens: 2900,
      reportedCostUsd: 0.3,
      costComplete: false,
    });
  });

  it("counts an invocation that reported nothing instead of dropping it", () => {
    const summary = summariseUsage([{ stage: "implement", harness: "opencode", modelId: "openrouter/example" }]);
    expect(summary.byHarness[0]).toMatchObject({ invocations: 1, invocationsWithoutUsage: 1, reportedCostUsd: null });
  });

  it("lists every model that was billed, including helper models", () => {
    const [first] = records;
    if (first?.usage === undefined) throw new Error("fixture");
    const model = { ...first.usage, modelId: "claude-haiku-5-5" };
    const summary = summariseUsage([
      { ...first, usage: { ...first.usage, byModel: [{ ...model, modelId: "claude-opus-5-5" }, model] } },
    ]);
    expect(summary.byHarness[0]?.models).toEqual(["claude-opus-5-5", "claude-haiku-5-5"]);
  });

  it("reports an idle run as zero spend", () => {
    expect(summariseUsage([])).toEqual({
      totals: {
        invocations: 0,
        invocationsWithoutUsage: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        reportedCostUsd: null,
        costComplete: true,
      },
      byHarness: [],
    });
  });
});
