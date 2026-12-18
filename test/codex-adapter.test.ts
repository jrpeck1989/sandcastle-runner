import { describe, expect, it, vi } from "vitest";
import { createHarnessRunner, type HarnessCommandExecutor, type HarnessInvocation } from "../src/core/harness-runner.ts";
import { codexAdapter } from "../src/adapters/codex.ts";

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "request_changes"] },
    findings: { type: "array", items: { type: "string" } },
  },
  required: ["verdict", "findings"],
  additionalProperties: false,
} as const;

const baseInvocation = (overrides: Partial<HarnessInvocation> = {}): HarnessInvocation => ({
  harness: "codex",
  mode: "implement",
  modelId: "gpt-6.2-sol",
  prompt: "Implement the feature carefully.",
  credentialMode: "api-key",
  env: { CODEX_API_KEY: "dummy-codex-api-key" },
  limits: { timeoutMs: 180_000, maxTurns: 100, maxBudgetUsd: 10 },
  ...overrides,
});

describe("codexAdapter", () => {
  it("constructs non-interactive stdin commands for implement/fix and read-only commands with native output-schema for review", () => {
    const impl = codexAdapter.prepareCommand(
      baseInvocation({
        mode: "implement",
        credentialMode: "subscription",
        env: { CODEX_ACCESS_TOKEN: "dummy-codex-token" },
        effort: "high",
      }),
    );
    expect(impl.ok).toBe(true);
    if (impl.ok) {
      expect(impl.prepared.command).toContain("codex exec --json");
      expect(impl.prepared.command).toContain("--dangerously-bypass-approvals-and-sandbox");
      expect(impl.prepared.command).toContain("-m 'gpt-6.2-sol'");
      expect(impl.prepared.command).toContain('model_reasoning_effort="high"');
      expect(impl.prepared.command).toContain("--ephemeral");
      expect(impl.prepared.command).not.toContain("Implement the feature carefully.");
      expect(impl.prepared.command).not.toContain("dummy-codex-token");
      expect(impl.prepared.stdin).toBe("Implement the feature carefully.");
      expect(impl.prepared.limitReport).toEqual({
        timeoutMs: 180_000,
        timeoutEnforcement: "orchestrator-abort",
        maxTurns: 100,
        maxTurnsEnforcement: "not-supported",
        maxBudgetUsd: 10,
        maxBudgetUsdEnforcement: "not-supported",
      });
    }

    const reviewInline = codexAdapter.prepareCommand(
      baseInvocation({
        mode: "review",
        modelId: "gpt-6.3-astra",
        effort: "high",
        outputSchema: REVIEW_SCHEMA,
      }),
    );
    expect(reviewInline.ok).toBe(true);
    if (reviewInline.ok) {
      expect(reviewInline.prepared.command).toContain("-s read-only");
      expect(reviewInline.prepared.command).toContain('approval_policy="never"');
      expect(reviewInline.prepared.command).not.toContain("--dangerously-bypass-approvals-and-sandbox");
      expect(reviewInline.prepared.command).toContain("--output-schema");
      expect(reviewInline.prepared.command).toContain(JSON.stringify(REVIEW_SCHEMA));
      expect(reviewInline.prepared.stdin).toBe("Implement the feature carefully.");
    }

    const reviewPath = codexAdapter.prepareCommand(
      baseInvocation({
        mode: "review",
        modelId: "gpt-6.3-astra",
        outputSchema: REVIEW_SCHEMA,
        outputSchemaPath: "/tmp/review-schema.json",
      }),
    );
    expect(reviewPath.ok).toBe(true);
    if (reviewPath.ok) {
      expect(reviewPath.prepared.command).toContain("--output-schema '/tmp/review-schema.json'");
      expect(reviewPath.prepared.command).not.toContain("mktemp");
    }
  });

  it("refuses dual credentials or mode mismatch with zero execution", async () => {
    const executor = vi.fn<HarnessCommandExecutor>();
    const runner = createHarnessRunner(codexAdapter, executor);

    const dual = await runner.run(
      baseInvocation({
        env: { CODEX_API_KEY: "dummy-k", CODEX_ACCESS_TOKEN: "dummy-t" },
      }),
    );
    expect(dual).toMatchObject({ ok: false, errorCode: "missing-access" });

    const wrongMode = await runner.run(
      baseInvocation({
        credentialMode: "subscription",
        env: { CODEX_API_KEY: "dummy-k" },
      }),
    );
    expect(wrongMode).toMatchObject({ ok: false, errorCode: "missing-access" });
    expect(executor).not.toHaveBeenCalled();
  });

  it("extracts answering model, normalised uncached/cached/reasoning token usage, cost, and structured output", async () => {
    const lines = [
      JSON.stringify({ type: "thread.started", thread_id: "thr-42", cli_version: "0.173.0" }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "item_1",
          type: "agent_message",
          model: "gpt-6.3-astra-2026-10-01",
          text: '{"verdict":"approve","findings":[]}',
        },
      }),
      JSON.stringify({
        type: "turn.completed",
        model: "gpt-6.3-astra-2026-10-01",
        usage: {
          input_tokens: 1500,
          cached_input_tokens: 900,
          output_tokens: 250,
          reasoning_output_tokens: 75,
        },
        total_cost_usd: 0.018,
      }),
    ];

    const runner = createHarnessRunner(codexAdapter, async () =>
      Promise.resolve({ lines, exitCode: 0, timedOut: false, durationMs: 310 }),
    );

    const result = await runner.run(
      baseInvocation({
        mode: "review",
        modelId: "gpt-6.3-astra",
        outputSchema: REVIEW_SCHEMA,
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output).toBe('{"verdict":"approve","findings":[]}');
    expect(result.structuredOutput).toEqual({ verdict: "approve", findings: [] });
    expect(result.evidence).toEqual({
      clientVersion: "0.173.0",
      sessionId: "thr-42",
      answeredBy: ["gpt-6.3-astra-2026-10-01"],
      usageFor: ["gpt-6.3-astra-2026-10-01"],
      turns: 1,
    });
    expect(result.usage).toEqual({
      inputTokens: 600,
      outputTokens: 250,
      cacheReadInputTokens: 900,
      cacheCreationInputTokens: 0,
      reasoningTokens: 75,
      totalTokens: 1750,
      reportedCostUsd: 0.018,
    });
  });

  it("fails fast on turn.failed even when exit code is 0 and catches silent model substitution", () => {
    const failed = codexAdapter.parseOutput(
      {
        lines: [
          JSON.stringify({ type: "thread.started", thread_id: "thr-1" }),
          JSON.stringify({ type: "turn.failed", error: { message: "upstream overloaded", code: "server_error" } }),
        ],
        exitCode: 0,
        timedOut: false,
      },
      baseInvocation(),
    );
    expect(failed).toMatchObject({ ok: false, errorCode: "provider-error" });

    const substituted = codexAdapter.parseOutput(
      {
        lines: [
          JSON.stringify({ type: "thread.started", thread_id: "thr-2" }),
          JSON.stringify({
            type: "item.completed",
            item: { id: "item_0", type: "agent_message", model: "gpt-6.2-mini", text: "done" },
          }),
          JSON.stringify({
            type: "turn.completed",
            model: "gpt-6.2-mini",
            usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 },
          }),
        ],
        exitCode: 0,
        timedOut: false,
      },
      baseInvocation({ modelId: "gpt-6.2-sol" }),
    );
    expect(substituted).toMatchObject({ ok: false, errorCode: "model-mismatch" });
  });
});
