import { describe, expect, it, vi } from "vitest";
import {
  buildLimitReport,
  classifyHarnessErrorText,
  createHarnessRunner,
  matchesAnsweringModel,
  verifyAnsweringModel,
  type HarnessAdapter,
  type HarnessCommandExecutor,
  type HarnessInvocation,
} from "../src/core/harness-runner.ts";

describe("matchesAnsweringModel", () => {
  it.each([
    // Exact, dated snapshots, context-window suffixes
    ["claude-opus-5-5", "claude-opus-5-5", undefined, true],
    ["claude-opus-5-5", "claude-opus-5-5-20261101", undefined, true],
    ["claude-opus-5-5", "claude-opus-5-5-2026-11-01", undefined, true],
    ["claude-opus-5-5", "claude-opus-5-5[1m]", undefined, true],
    ["claude-opus-5-5", "claude-opus-5-5-20261101[1m]", undefined, true],
    // Effort suffixes (Antigravity & colon/dash/parenthetical variants)
    ["gemini-4-neon", "gemini-4-neon-high", "high", true],
    ["gemini-4-neon", "gemini-4-neon:high", "high", true],
    ["gemini-4-neon", "gemini-4-neon (high)", "high", true],
    ["gemini-4-neon", "models/gemini-4-neon-high", "high", true],
    ["gemini-4-neon", "gemini-4-neon-medium", undefined, true],
    ["gemini-4-neon", "gemini-4-neon-high[1m]", "high", true],
    ["gemini-4-neon", "gemini-4-neon-20261101-high", "high", true],
    // Routing prefixes (OpenRouter / Google / OpenAI)
    ["openrouter/deepseek/deepseek-v4.1-flash-1017", "deepseek/deepseek-v4.1-flash-1017", undefined, true],
    ["gpt-6.2-sol", "openai/gpt-6.2-sol-2026-10-01", undefined, true],
    // Silent substitutions and invalid variants MUST fail fast
    ["claude-opus-5-5", "claude-sonnet-5-5", undefined, false],
    ["claude-opus-5-5", "claude-opus-5-50", undefined, false],
    ["claude-opus-5-5", "claude-opus-5-5-fast", undefined, false],
    ["claude-opus-5-5", "claude-opus-5-5-2026110", undefined, false],
    ["claude-opus-5-5", "claude-opus-5", undefined, false],
    ["claude-opus-5-5", "", undefined, false],
    // Pinned snapshot mismatch
    ["claude-opus-5-5-20261101", "claude-opus-5-5-20260901", undefined, false],
    // Silent effort downgrade when explicit effort was requested
    ["gemini-4-neon", "gemini-4-neon-low", "high", false],
    // Context window mismatch when both specify different windows
    ["claude-opus-5-5[1m]", "claude-opus-5-5[200k]", undefined, false],
  ] as const)("requested=%s reported=%s effort=%s -> %s", (requested, reported, effort, expected) => {
    expect(matchesAnsweringModel(requested, reported, effort === undefined ? undefined : { expectedEffort: effort })).toBe(expected);
  });
});

describe("verifyAnsweringModel", () => {
  it("passes when every answering model matches even alongside helper models in usage", () => {
    const verdict = verifyAnsweringModel(
      "claude-opus-5-5",
      { answeredBy: ["claude-opus-5-5-20261101"], usageFor: ["claude-opus-5-5-20261101", "claude-haiku-5-5"] },
    );
    expect(verdict).toEqual({ ok: true, answeringModels: ["claude-opus-5-5-20261101"] });
  });

  it("fails with model-mismatch when a provider silently substitutes another model", () => {
    const verdict = verifyAnsweringModel("gemini-4-neon", { answeredBy: ["gemini-4-flash"], usageFor: ["gemini-4-flash"] });
    expect(verdict).toEqual({
      ok: false,
      errorCode: "model-mismatch",
      detail: 'requested model "gemini-4-neon" but the harness reported "gemini-4-flash"',
    });
  });

  it("fails with malformed-result when neither answeredBy nor usageFor identifies a model", () => {
    const verdict = verifyAnsweringModel("gpt-6.2-sol", { answeredBy: [], usageFor: [] });
    expect(verdict).toMatchObject({ ok: false, errorCode: "malformed-result" });
  });
});

describe("classifyHarnessErrorText", () => {
  it.each([
    ["There's an issue with the selected model (x). It may not exist or you may not have access to it.", undefined, "model-unavailable"],
    ["API Error: 404 model: x", "not_found_error", "model-unavailable"],
    ["AGY_ERROR {\"code\":\"MODEL_NOT_FOUND\",\"message\":\"Unknown model\"}", "MODEL_NOT_FOUND", "model-unavailable"],
    ["Not logged in · Please run /login", "no_credential", "missing-access"],
    ["Failed to authenticate. API Error: 401 OAuth access token is invalid.", "authentication_error", "missing-access"],
    ["API Error: 403 forbidden", "permission_error", "missing-access"],
    ["API_KEY_INVALID: provided Gemini API key is invalid", undefined, "missing-access"],
    ["API Error: 429 usage limit reached", "rate_limit_error", "provider-error"],
    ["upstream overloaded, please retry", "overloaded_error", "provider-error"],
  ] as const)("classifies %s (%s) as %s", (message, code, expected) => {
    expect(classifyHarnessErrorText(message, code)).toBe(expected);
  });
});

describe("buildLimitReport", () => {
  it("reports client-enforced caps for Claude Code and explicitly reports unsupported turn/budget caps for Codex and Antigravity", () => {
    const limits = { timeoutMs: 120_000, maxTurns: 10, maxBudgetUsd: 2 };
    expect(buildLimitReport("claude-code", limits)).toEqual({
      timeoutMs: 120_000,
      timeoutEnforcement: "orchestrator-abort",
      maxTurns: 10,
      maxTurnsEnforcement: "client-flag",
      maxBudgetUsd: 2,
      maxBudgetUsdEnforcement: "client-flag",
    });
    expect(buildLimitReport("codex", limits)).toEqual({
      timeoutMs: 120_000,
      timeoutEnforcement: "orchestrator-abort",
      maxTurns: 10,
      maxTurnsEnforcement: "not-supported",
      maxBudgetUsd: 2,
      maxBudgetUsdEnforcement: "not-supported",
    });
    expect(buildLimitReport("antigravity", limits)).toEqual({
      timeoutMs: 120_000,
      timeoutEnforcement: "orchestrator-and-client-flag",
      maxTurns: 10,
      maxTurnsEnforcement: "not-supported",
      maxBudgetUsd: 2,
      maxBudgetUsdEnforcement: "not-supported",
    });
  });
});

describe("createHarnessRunner", () => {
  const dummyAdapter: HarnessAdapter = {
    id: "claude-code",
    prepareCommand: (invocation) => {
      if (!invocation.env.ANTHROPIC_API_KEY) {
        return { ok: false, errorCode: "missing-access", detail: "ANTHROPIC_API_KEY is missing" };
      }
      return {
        ok: true,
        prepared: {
          harness: "claude-code",
          command: "claude --print",
          stdin: invocation.prompt,
          env: invocation.env,
          captureSessions: false,
          limitReport: buildLimitReport("claude-code", invocation.limits),
        },
      };
    },
    parseStreamLine: () => [],
    parseOutput: (raw, invocation) => {
      const limitReport = buildLimitReport("claude-code", invocation.limits);
      if (raw.timedOut) {
        return {
          ok: false,
          harness: "claude-code",
          errorCode: "timeout",
          detail: "wall-clock timeout exceeded",
          limitReport,
          evidence: { answeredBy: [], usageFor: [] },
        };
      }
      return {
        ok: true,
        harness: "claude-code",
        output: raw.lines.join("\n"),
        limitReport,
        evidence: { answeredBy: [invocation.modelId], usageFor: [invocation.modelId] },
        usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, totalTokens: 15 },
      };
    },
  };

  const baseInvocation: HarnessInvocation = {
    harness: "claude-code",
    mode: "probe",
    modelId: "claude-opus-5-5",
    prompt: "say ok",
    credentialMode: "api-key",
    env: { ANTHROPIC_API_KEY: "dummy-key" },
    limits: { timeoutMs: 50, maxTurns: 1, maxBudgetUsd: 0.5 },
  };

  it("refuses invalid credentials with zero calls to the executor", async () => {
    const executor = vi.fn<HarnessCommandExecutor>();
    const runner = createHarnessRunner(dummyAdapter, executor);
    const result = await runner.run({ ...baseInvocation, env: {} });
    expect(result).toMatchObject({ ok: false, errorCode: "missing-access" });
    expect(executor).not.toHaveBeenCalled();
  });

  it("enforces wall-clock timeout and aborts the executor signal when a run hangs", async () => {
    let aborted = false;
    const hangingExecutor: HarnessCommandExecutor = (_prepared, { signal }) =>
      new Promise((resolve) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
        });
        // Never resolves on its own within 50ms
        setTimeout(() => {
          resolve({ lines: [], exitCode: 0, timedOut: false });
        }, 5_000);
      });

    const runner = createHarnessRunner(dummyAdapter, hangingExecutor);
    const result = await runner.run(baseInvocation);
    expect(result).toMatchObject({ ok: false, errorCode: "timeout" });
    expect(aborted).toBe(true);
  });
});
