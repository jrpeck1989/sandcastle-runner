import { describe, expect, it, vi } from "vitest";
import { createHarnessRunner, type HarnessCommandExecutor, type HarnessInvocation } from "../src/core/harness-runner.ts";
import { antigravityAdapter, antigravityStdin } from "../src/adapters/antigravity.ts";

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
  harness: "antigravity",
  mode: "implement",
  modelId: "gemini-4-neon",
  prompt: "Implement the requested change.",
  credentialMode: "api-key",
  env: { GEMINI_API_KEY: "dummy-gemini-api-key" },
  limits: { timeoutMs: 120_000, maxTurns: 80, maxBudgetUsd: 5 },
  ...overrides,
});

describe("antigravityAdapter", () => {
  it("passes inline session provider settings without scripting temporary home settings files", () => {
    const impl = antigravityAdapter.prepareCommand(baseInvocation({ mode: "implement", effort: "high" }));
    expect(impl.ok).toBe(true);
    if (!impl.ok) return;

    const { command, stdin, limitReport } = impl.prepared;
    // agy 1.6 reads `-p` as "take the next argument as the prompt", so stdin
    // stream-json mode must not pass `-p` at all.
    expect(command).toContain("agy --input-format stream-json --output-format stream-json");
    expect(command).not.toMatch(/ (-p|--print|--prompt)( |=|$)/);
    expect(command).toContain(`--settings '{"modelProvider":"gemini"}'`);
    expect(command).toContain("--model 'gemini-4-neon'");
    expect(command).toContain("--effort high");
    expect(command).toContain("--print-timeout 120s");
    expect(command).toContain("--mode auto");
    expect(command).toContain("--dangerously-skip-permissions");
    expect(command).not.toContain("mktemp");
    expect(command).not.toContain("settings.json");
    expect(command).not.toContain("--disable-slash-commands");
    expect(command).not.toContain("Implement the requested change.");
    expect(command).not.toContain("dummy-gemini-api-key");
    expect(JSON.parse(stdin ?? "")).toEqual({
      type: "user",
      message: { role: "user", content: "Implement the requested change." },
    });
    expect(limitReport).toEqual({
      timeoutMs: 120_000,
      timeoutEnforcement: "orchestrator-and-client-flag",
      maxTurns: 80,
      maxTurnsEnforcement: "not-supported",
      maxBudgetUsd: 5,
      maxBudgetUsdEnforcement: "not-supported",
    });
  });

  it("uses unattended auto mode for fix, read-only plan mode with JSON schema for review, and disables slash commands for probes", () => {
    const fix = antigravityAdapter.prepareCommand(baseInvocation({ mode: "fix" }));
    expect(fix.ok).toBe(true);
    if (fix.ok) {
      expect(fix.prepared.command).toContain("--mode auto");
      expect(fix.prepared.command).toContain("--dangerously-skip-permissions");
      expect(fix.prepared.command).not.toContain("--effort");
    }

    const review = antigravityAdapter.prepareCommand(
      baseInvocation({ mode: "review", effort: "high", outputSchema: REVIEW_SCHEMA }),
    );
    expect(review.ok).toBe(true);
    if (review.ok) {
      expect(review.prepared.command).toContain("--mode plan");
      expect(review.prepared.command).not.toContain("--mode auto");
      expect(review.prepared.command).not.toContain("--dangerously-skip-permissions");
      expect(review.prepared.command).toContain(`--json-schema '${JSON.stringify(REVIEW_SCHEMA)}'`);
    }

    const probe = antigravityAdapter.prepareCommand(baseInvocation({ mode: "probe" }));
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.prepared.command).toContain("--mode plan");
      expect(probe.prepared.command).toContain("--disable-slash-commands");
      expect(probe.prepared.command).not.toContain("--dangerously-skip-permissions");
    }
  });

  it("explicitly refuses subscription mode with zero execution", async () => {
    const executor = vi.fn<HarnessCommandExecutor>();
    const runner = createHarnessRunner(antigravityAdapter, executor);
    const result = await runner.run(
      baseInvocation({
        credentialMode: "subscription",
        env: { GEMINI_API_KEY: "dummy-gemini-api-key" },
      }),
    );
    expect(result).toMatchObject({ ok: false, errorCode: "missing-access" });
    expect(executor).not.toHaveBeenCalled();
  });

  it("normalises effort-suffixed answering models, extracts token usage/cost from stats, and validates structured output", async () => {
    const lines = [
      JSON.stringify({ type: "init", model: "gemini-4-neon", cli_version: "1.9.0", session_id: "agy-sess-1" }),
      JSON.stringify({
        type: "assistant",
        model: "models/gemini-4-neon-high",
        message: { role: "assistant", model: "models/gemini-4-neon-high", content: '{"verdict":"approve","findings":[]}' },
      }),
      JSON.stringify({
        type: "result",
        status: "success",
        model: "gemini-4-neon-high",
        response: '{"verdict":"approve","findings":[]}',
        structured_output: { verdict: "approve", findings: [] },
        stats: {
          models: {
            "gemini-4-neon-high": {
              tokens: {
                input: 900,
                output: 200,
                cached: 300,
                thoughts: 60,
              },
              cost_usd: 0.011,
            },
          },
          total_cost_usd: 0.011,
        },
      }),
    ];

    const runner = createHarnessRunner(antigravityAdapter, async () =>
      Promise.resolve({ lines, exitCode: 0, timedOut: false, durationMs: 250 }),
    );

    const result = await runner.run(
      baseInvocation({ mode: "review", effort: "high", outputSchema: REVIEW_SCHEMA }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.structuredOutput).toEqual({ verdict: "approve", findings: [] });
    expect(result.evidence).toEqual({
      clientVersion: "1.9.0",
      sessionId: "agy-sess-1",
      answeredBy: ["models/gemini-4-neon-high", "gemini-4-neon-high"],
      usageFor: ["gemini-4-neon-high"],
    });
    expect(result.usage).toEqual({
      inputTokens: 900,
      outputTokens: 200,
      cacheReadInputTokens: 300,
      cacheCreationInputTokens: 0,
      reasoningTokens: 60,
      totalTokens: 1460,
      reportedCostUsd: 0.011,
      byModel: [
        {
          modelId: "gemini-4-neon-high",
          inputTokens: 900,
          outputTokens: 200,
          cacheReadInputTokens: 300,
          cacheCreationInputTokens: 0,
          reasoningTokens: 60,
          totalTokens: 1460,
          reportedCostUsd: 0.011,
        },
      ],
    });
  });

  it("classifies AGY_ERROR lines, error results on exit 0, and silent model/effort substitutions", () => {
    const unavailable = antigravityAdapter.parseOutput(
      {
        lines: [
          JSON.stringify({ type: "init", model: "gemini-4-neon" }),
          `AGY_ERROR ${JSON.stringify({ code: "MODEL_NOT_FOUND", message: "model gemini-4-neon not found" })}`,
        ],
        exitCode: 3,
        timedOut: false,
      },
      baseInvocation(),
    );
    expect(unavailable).toMatchObject({ ok: false, errorCode: "model-unavailable" });

    const authFailureOnExitZero = antigravityAdapter.parseOutput(
      {
        lines: [
          JSON.stringify({ type: "init", model: "gemini-4-neon" }),
          JSON.stringify({ type: "result", status: "error", error: { code: "API_KEY_INVALID", message: "Invalid Gemini API key" } }),
        ],
        exitCode: 0,
        timedOut: false,
      },
      baseInvocation(),
    );
    expect(authFailureOnExitZero).toMatchObject({ ok: false, errorCode: "missing-access" });

    const downgradedEffort = antigravityAdapter.parseOutput(
      {
        lines: [
          JSON.stringify({ type: "init", model: "gemini-4-neon" }),
          JSON.stringify({ type: "result", status: "success", model: "gemini-4-neon-low", response: "ok" }),
        ],
        exitCode: 0,
        timedOut: false,
      },
      baseInvocation({ effort: "high" }),
    );
    expect(downgradedEffort).toMatchObject({ ok: false, errorCode: "model-mismatch" });

    expect(antigravityStdin("hello")).toBe('{"type":"user","message":{"role":"user","content":"hello"}}\n');
  });
});
