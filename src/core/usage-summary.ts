/**
 * Pure aggregation of normalised harness usage across one run.
 *
 * The harness adapters already turn each CLI's output into `HarnessUsage`.
 * This module only adds those up, and says plainly when a number is partial.
 */
import type { HarnessId } from "./harness-registry.ts";
import type { HarnessInvocationMode, HarnessUsage } from "./harness-runner.ts";

/** One harness invocation. `usage` is missing when the harness reported none. */
export interface UsageRecord {
  readonly stage: HarnessInvocationMode;
  readonly harness: HarnessId;
  readonly modelId: string;
  readonly usage?: HarnessUsage;
}

export interface UsageTotals {
  readonly invocations: number;
  readonly invocationsWithoutUsage: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly cacheCreationInputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  /** Sum of the costs harnesses reported, or null when none did. Never estimated. */
  readonly reportedCostUsd: number | null;
  /** False when at least one invocation reported no cost, so the real spend is higher. */
  readonly costComplete: boolean;
}

export interface HarnessUsageTotals extends UsageTotals {
  readonly harness: HarnessId;
  readonly models: readonly string[];
}

export interface RunUsageSummary {
  readonly totals: UsageTotals;
  readonly byHarness: readonly HarnessUsageTotals[];
}

const MICRO = 1_000_000;

const totalsOf = (records: readonly UsageRecord[]): UsageTotals => {
  const sum = (read: (usage: HarnessUsage) => number | undefined): number =>
    records.reduce((total, { usage }) => total + (usage === undefined ? 0 : (read(usage) ?? 0)), 0);
  const costs = records.flatMap(({ usage }) => (usage?.reportedCostUsd === undefined ? [] : [usage.reportedCostUsd]));
  return {
    invocations: records.length,
    invocationsWithoutUsage: records.filter(({ usage }) => usage === undefined).length,
    inputTokens: sum((usage) => usage.inputTokens),
    outputTokens: sum((usage) => usage.outputTokens),
    cacheReadInputTokens: sum((usage) => usage.cacheReadInputTokens),
    cacheCreationInputTokens: sum((usage) => usage.cacheCreationInputTokens),
    reasoningTokens: sum((usage) => usage.reasoningTokens),
    totalTokens: sum((usage) => usage.totalTokens),
    reportedCostUsd:
      costs.length === 0 ? null : Math.round(costs.reduce((total, cost) => total + cost, 0) * MICRO) / MICRO,
    costComplete: costs.length === records.length,
  };
};

const modelsOf = (records: readonly UsageRecord[]): string[] => [
  ...new Set(
    records.flatMap(({ modelId, usage }) =>
      usage?.byModel === undefined || usage.byModel.length === 0 ? [modelId] : usage.byModel.map((model) => model.modelId),
    ),
  ),
];

/** Adds up usage for the whole run and per harness, in order of first use. */
export const summariseUsage = (records: readonly UsageRecord[]): RunUsageSummary => ({
  totals: totalsOf(records),
  byHarness: [...new Set(records.map(({ harness }) => harness))].map((harness) => {
    const own = records.filter((record) => record.harness === harness);
    return { harness, models: modelsOf(own), ...totalsOf(own) };
  }),
});
