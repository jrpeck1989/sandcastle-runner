import { describe, expect, it, vi } from "vitest";
import {
  buildOpenCodeCommand,
  buildOpenCodeRuntimeConfig,
  normaliseOpenRouterModelId,
  OPENCODE_CONFIG_CONTENT_ENV,
  OPENCODE_DISABLE_AUTOUPDATE_ENV,
  opencodeAdapter,
  parseOpenCodeStreamLine,
  stripOpenRouterPrefix,
} from "../src/adapters/opencode.ts";
import { validateContainerEnv } from "../src/core/harness-credentials.ts";
import {
  createHarnessRunner,
  type HarnessCommandExecutor,
  type HarnessInvocation,
} from "../src/core/harness-runner.ts";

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
  harness: "opencode",
  mode: "implement",
  modelId: "openrouter/deepseek/deepseek-v4.1-flash-1017",
  prompt: "Implement the requested change.",
  credentialMode: "api-key",
  env: { OPENROUTER_API_KEY: "dummy-openrouter-api-key" },
  limits: { timeoutMs: 180_000, maxTurns: 100, maxBudgetUsd: 10 },
  ...overrides,
});

describe("OpenRouter model prefix normalisation and runtime config", () => {
  it("normalises openrouter/ prefixes in opposite directions for CLI --model vs provider.openrouter.models keys", () => {
    expect(normaliseOpenRouterModelId("deepseek/deepseek-v4.1-flash-1017")).toBe(
      "openrouter/deepseek/deepseek-v4.1-flash-1017",
    );
    expect(normaliseOpenRouterModelId("openrouter/deepseek/deepseek-v4.1-flash-1017")).toBe(
      "openrouter/deepseek/deepseek-v4.1-flash-1017",
    );
    expect(normaliseOpenRouterModelId("  OpenRouter/anthropic/claude-sonnet-5  ")).toBe(
      "openrouter/anthropic/claude-sonnet-5",
    );

    expect(stripOpenRouterPrefix("openrouter/deepseek/deepseek-v4.1-flash-1017")).toBe(
      "deepseek/deepseek-v4.1-flash-1017",
    );
    expect(stripOpenRouterPrefix("deepseek/deepseek-v4.1-flash-1017")).toBe(
      "deepseek/deepseek-v4.1-flash-1017",
    );
    expect(stripOpenRouterPrefix("  OpenRouter/anthropic/claude-sonnet-5  ")).toBe(
      "anthropic/claude-sonnet-5",
    );
  });

  it("builds runtime OPENCODE_CONFIG_CONTENT with allow permissions for work modes and read-only/deny permissions for review/probe", () => {
    const implConfig = buildOpenCodeRuntimeConfig(
      ["openrouter/deepseek/deepseek-v4.1-flash-1017", "anthropic/claude-sonnet-5"],
      "implement",
    );
    expect(implConfig).toEqual({
      autoupdate: false,
      permission: { "*": "allow" },
      provider: {
        openrouter: {
          models: {
            "deepseek/deepseek-v4.1-flash-1017": {},
            "anthropic/claude-sonnet-5": {},
          },
        },
      },
    });

    const fixConfig = buildOpenCodeRuntimeConfig(["openrouter/deepseek/deepseek-v4.1-flash-1017"], "fix");
    expect(fixConfig.permission).toEqual({ "*": "allow" });

    const reviewConfig = buildOpenCodeRuntimeConfig(["openrouter/deepseek/deepseek-v4.1-flash-1017"], "review");
    expect(reviewConfig.permission["*"]).toBe("deny");
    expect(reviewConfig.permission.read).toBe("allow");
    expect(reviewConfig.permission.glob).toBe("allow");
    expect(reviewConfig.permission.grep).toBe("allow");
    expect(reviewConfig.permission.list).toBe("allow");
    expect(reviewConfig.permission.edit).toBe("deny");
    expect(reviewConfig.permission.write).toBe("deny");
    expect(reviewConfig.permission.bash).toBe("deny");

    const prWriterConfig = buildOpenCodeRuntimeConfig(["openrouter/deepseek/deepseek-v4.1-flash-1017"], "pr-writer");
    expect(prWriterConfig.permission).toEqual(reviewConfig.permission);

    const probeConfig = buildOpenCodeRuntimeConfig(["openrouter/deepseek/deepseek-v4.1-flash-1017"], "probe");
    expect(probeConfig.permission).toEqual({ "*": "deny" });
  });
});

describe("opencodeAdapter", () => {
  it("constructs work, review, pr-writer, and probe commands with runtime OPENCODE_CONFIG_CONTENT, OPENCODE_DISABLE_AUTOUPDATE=1, variant mapping, and stdin prompt delivery", () => {
    const inputEnv = { OPENROUTER_API_KEY: "dummy-openrouter-api-key" };
    const impl = opencodeAdapter.prepareCommand(
      baseInvocation({
        mode: "implement",
        modelId: "deepseek/deepseek-v4.1-flash-1017",
        effort: "high",
        env: inputEnv,
      }),
    );
    expect(impl.ok).toBe(true);
    if (!impl.ok) return;

    expect(impl.prepared.captureSessions).toBe(false);
    expect(impl.prepared.command).toContain("opencode run --format json");
    expect(impl.prepared.command).toContain("--model 'openrouter/deepseek/deepseek-v4.1-flash-1017'");
    expect(impl.prepared.command).toContain("--variant high");
    expect(impl.prepared.command).toContain("--agent build");
    expect(impl.prepared.command).not.toContain("Implement the requested change.");
    expect(impl.prepared.command).not.toContain("dummy-openrouter-api-key");
    expect(impl.prepared.stdin).toBe("Implement the requested change.");
    expect(impl.prepared.env[OPENCODE_DISABLE_AUTOUPDATE_ENV]).toBe("1");
    expect(impl.prepared.env.OPENROUTER_API_KEY).toBe("dummy-openrouter-api-key");
    expect(validateContainerEnv("opencode", impl.prepared.env, "api-key")).toEqual([]);
    // Does not mutate caller env object
    expect(Object.keys(inputEnv)).toEqual(["OPENROUTER_API_KEY"]);

    const parsedImplConfig = JSON.parse(impl.prepared.env[OPENCODE_CONFIG_CONTENT_ENV] ?? "{}") as Record<
      string,
      unknown
    >;
    expect(parsedImplConfig).toEqual({
      autoupdate: false,
      permission: { "*": "allow" },
      provider: {
        openrouter: {
          models: {
            "deepseek/deepseek-v4.1-flash-1017": {},
          },
        },
      },
    });
    expect(impl.prepared.limitReport).toEqual({
      timeoutMs: 180_000,
      timeoutEnforcement: "orchestrator-abort",
      maxTurns: 100,
      maxTurnsEnforcement: "not-supported",
      maxBudgetUsd: 10,
      maxBudgetUsdEnforcement: "not-supported",
    });

    const review = opencodeAdapter.prepareCommand(
      baseInvocation({
        mode: "review",
        modelId: "openrouter/anthropic/claude-sonnet-5",
        effort: "medium",
        outputSchema: REVIEW_SCHEMA,
      }),
    );
    expect(review.ok).toBe(true);
    if (review.ok) {
      expect(review.prepared.command).toContain("--model 'openrouter/anthropic/claude-sonnet-5'");
      expect(review.prepared.command).toContain("--variant medium");
      expect(review.prepared.command).toContain("--agent plan");
      expect(review.prepared.command).not.toContain("--agent build");
      const reviewConfig = JSON.parse(review.prepared.env[OPENCODE_CONFIG_CONTENT_ENV] ?? "{}") as {
        permission: Record<string, string>;
        provider: { openrouter: { models: Record<string, unknown> } };
      };
      expect(reviewConfig.permission["*"]).toBe("deny");
      expect(reviewConfig.permission.read).toBe("allow");
      expect(reviewConfig.permission.edit).toBe("deny");
      expect(reviewConfig.permission.bash).toBe("deny");
      expect(reviewConfig.provider.openrouter.models).toEqual({ "anthropic/claude-sonnet-5": {} });
    }

    const probe = opencodeAdapter.prepareCommand(baseInvocation({ mode: "probe" }));
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.prepared.command).toContain("--agent plan");
      expect(probe.prepared.command).not.toContain("--variant");
      const probeConfig = JSON.parse(probe.prepared.env[OPENCODE_CONFIG_CONTENT_ENV] ?? "{}") as {
        permission: Record<string, string>;
      };
      expect(probeConfig.permission).toEqual({ "*": "deny" });
    }

    expect(buildOpenCodeCommand(baseInvocation({ mode: "fix", effort: "xhigh" }))).toBe(
      "opencode run --format json --model 'openrouter/deepseek/deepseek-v4.1-flash-1017' --variant xhigh --agent build",
    );
  });

  it("refuses subscription mode, empty openrouter/ model id, and foreign or ambiguous credentials with zero execution", async () => {
    const executor = vi.fn<HarnessCommandExecutor>();
    const runner = createHarnessRunner(opencodeAdapter, executor);

    expect(
      await runner.run(baseInvocation({ credentialMode: "subscription" })),
    ).toMatchObject({ ok: false, errorCode: "missing-access" });

    expect(
      await runner.run(baseInvocation({ env: { OPENROUTER_API_KEY: "dummy", ANTHROPIC_API_KEY: "other" } })),
    ).toMatchObject({ ok: false, errorCode: "missing-access" });

    expect(
      await runner.run(baseInvocation({ modelId: "openrouter/" })),
    ).toMatchObject({ ok: false, errorCode: "model-unavailable" });

    expect(executor).not.toHaveBeenCalled();
  });

  it("parses OpenCode JSONL stream lines into normalised HarnessStreamEvent records", () => {
    expect(
      parseOpenCodeStreamLine(JSON.stringify({ type: "step_start", sessionID: "ses_123", part: { type: "step-start" } })),
    ).toEqual([{ type: "session_id", sessionId: "ses_123" }]);

    expect(
      parseOpenCodeStreamLine(JSON.stringify({ type: "text", part: { type: "text", text: "Hello world" } })),
    ).toEqual([
      { type: "text", text: "Hello world" },
      { type: "result", result: "Hello world" },
    ]);

    expect(
      parseOpenCodeStreamLine(
        JSON.stringify({
          type: "tool_use",
          part: {
            type: "tool",
            tool: "bash",
            state: { status: "completed", input: { command: "npm test" } },
          },
        }),
      ),
    ).toEqual([{ type: "tool_call", name: "bash", args: "npm test" }]);

    expect(
      parseOpenCodeStreamLine(
        JSON.stringify({
          type: "tool_use",
          part: {
            type: "tool",
            tool: "read",
            state: { status: "running", input: { filePath: "README.md" } },
          },
        }),
      ),
    ).toEqual([]);

    expect(
      parseOpenCodeStreamLine(
        JSON.stringify({
          type: "error",
          error: { name: "APIError", data: { message: "Rate limit exceeded", statusCode: 429 } },
        }),
      ),
    ).toEqual([{ type: "error", message: "Rate limit exceeded" }]);

    expect(parseOpenCodeStreamLine("non-json log noise")).toEqual([]);
  });

  it("accumulates multi-step token usage (including reasoning and cache), reported cost, final-step answer, and verifies openrouter/-normalised model identity", async () => {
    const lines = [
      JSON.stringify({
        type: "step_start",
        sessionID: "ses_multi_1",
        version: "2.6.3",
        part: { type: "step-start", messageID: "msg_1" },
      }),
      JSON.stringify({
        type: "text",
        sessionID: "ses_multi_1",
        part: { type: "text", messageID: "msg_1", text: "Inspecting files first..." },
      }),
      JSON.stringify({
        type: "tool_use",
        sessionID: "ses_multi_1",
        part: {
          type: "tool",
          tool: "read",
          state: { status: "completed", input: { filePath: "src/index.ts" } },
        },
      }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "ses_multi_1",
        part: {
          type: "step-finish",
          messageID: "msg_1",
          reason: "tool-calls",
          providerID: "openrouter",
          modelID: "deepseek/deepseek-v4.1-flash-1017",
          cost: 0.002,
          tokens: {
            input: 400,
            output: 60,
            reasoning: 25,
            cache: { read: 100, write: 50 },
          },
        },
      }),
      JSON.stringify({
        type: "step_start",
        sessionID: "ses_multi_1",
        part: { type: "step-start", messageID: "msg_2" },
      }),
      JSON.stringify({
        type: "text",
        sessionID: "ses_multi_1",
        part: { type: "text", messageID: "msg_2", text: '{"verdict":"approve","findings":[]}' },
      }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "ses_multi_1",
        part: {
          type: "step-finish",
          messageID: "msg_2",
          reason: "stop",
          model: "deepseek/deepseek-v4.1-flash-1017",
          cost: 0.003,
          tokens: {
            input: 600,
            output: 140,
            reasoning: 55,
            cache: { read: 200, write: 30 },
          },
        },
      }),
    ];

    const runner = createHarnessRunner(opencodeAdapter, async () =>
      Promise.resolve({ lines, exitCode: 0, timedOut: false, durationMs: 320 }),
    );

    const result = await runner.run(
      baseInvocation({
        mode: "review",
        modelId: "deepseek/deepseek-v4.1-flash-1017",
        effort: "high",
        outputSchema: REVIEW_SCHEMA,
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output).toBe('{"verdict":"approve","findings":[]}');
    expect(result.structuredOutput).toEqual({ verdict: "approve", findings: [] });
    expect(result.evidence).toEqual({
      clientVersion: "2.6.3",
      sessionId: "ses_multi_1",
      answeredBy: ["openrouter/deepseek/deepseek-v4.1-flash-1017", "deepseek/deepseek-v4.1-flash-1017"],
      usageFor: ["openrouter/deepseek/deepseek-v4.1-flash-1017", "deepseek/deepseek-v4.1-flash-1017"],
      turns: 2,
    });
    expect(result.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadInputTokens: 300,
      cacheCreationInputTokens: 80,
      reasoningTokens: 80,
      totalTokens: 1660,
      reportedCostUsd: 0.005,
      byModel: [
        {
          modelId: "openrouter/deepseek/deepseek-v4.1-flash-1017",
          inputTokens: 400,
          outputTokens: 60,
          cacheReadInputTokens: 100,
          cacheCreationInputTokens: 50,
          reasoningTokens: 25,
          totalTokens: 635,
          reportedCostUsd: 0.002,
        },
        {
          modelId: "deepseek/deepseek-v4.1-flash-1017",
          inputTokens: 600,
          outputTokens: 140,
          cacheReadInputTokens: 200,
          cacheCreationInputTokens: 30,
          reasoningTokens: 55,
          totalTokens: 1025,
          reportedCostUsd: 0.003,
        },
      ],
    });
  });

  it("classifies OpenRouter ZDR / model-not-found, ProviderAuthError / 401, rate limits, model mismatch, and truncated streams", () => {
    // OpenRouter ZDR policy refusal -> model-unavailable
    const zdrFailure = opencodeAdapter.parseOutput(
      {
        lines: [
          JSON.stringify({ type: "step_start", sessionID: "ses_zdr" }),
          JSON.stringify({
            type: "error",
            sessionID: "ses_zdr",
            error: {
              name: "APIError",
              data: {
                message: "Not Found",
                statusCode: 404,
                responseBody: JSON.stringify({
                  error: {
                    message: "No endpoints found matching your data policy (Zero Data Retention).",
                    code: 404,
                  },
                }),
              },
            },
          }),
        ],
        exitCode: 1,
        timedOut: false,
      },
      baseInvocation(),
    );
    expect(zdrFailure).toMatchObject({ ok: false, errorCode: "model-unavailable" });
    if (!zdrFailure.ok) {
      expect(zdrFailure.detail).toContain("Zero Data Retention");
    }

    // ProviderAuthError with 401 even on exitCode 0 -> missing-access
    const authFailure = opencodeAdapter.parseOutput(
      {
        lines: [
          JSON.stringify({
            type: "error",
            error: {
              name: "ProviderAuthError",
              data: { message: "User not found.", statusCode: 401 },
            },
          }),
        ],
        exitCode: 0,
        timedOut: false,
      },
      baseInvocation(),
    );
    expect(authFailure).toMatchObject({ ok: false, errorCode: "missing-access" });

    // Rate limit 429 -> provider-error
    const rateLimited = opencodeAdapter.parseOutput(
      {
        lines: [
          JSON.stringify({
            type: "error",
            error: {
              name: "APIError",
              data: { message: "Too Many Requests", statusCode: 429 },
            },
          }),
        ],
        exitCode: 1,
        timedOut: false,
      },
      baseInvocation(),
    );
    expect(rateLimited).toMatchObject({ ok: false, errorCode: "provider-error" });

    // Silent model substitution -> model-mismatch
    const substituted = opencodeAdapter.parseOutput(
      {
        lines: [
          JSON.stringify({ type: "step_start", sessionID: "ses_swap" }),
          JSON.stringify({ type: "text", part: { type: "text", text: "ok" } }),
          JSON.stringify({
            type: "step_finish",
            part: {
              type: "step-finish",
              reason: "stop",
              model: "openrouter/qwen/qwen3-coder",
              cost: 0.001,
              tokens: { input: 10, output: 5, cache: { read: 0, write: 0 } },
            },
          }),
        ],
        exitCode: 0,
        timedOut: false,
      },
      baseInvocation(),
    );
    expect(substituted).toMatchObject({ ok: false, errorCode: "model-mismatch" });

    // Truncated stream (text emitted without step_finish) -> malformed-result
    const truncated = opencodeAdapter.parseOutput(
      {
        lines: [
          JSON.stringify({ type: "step_start", sessionID: "ses_trunc" }),
          JSON.stringify({ type: "text", part: { type: "text", text: "partial answer" } }),
        ],
        exitCode: 0,
        timedOut: false,
      },
      baseInvocation(),
    );
    expect(truncated).toMatchObject({ ok: false, errorCode: "malformed-result" });

    // step_finish with reason: "error" and structured error object -> classified cleanly
    const stepFinishAuthError = opencodeAdapter.parseOutput(
      {
        lines: [
          JSON.stringify({ type: "step_start", sessionID: "ses_err_step" }),
          JSON.stringify({
            type: "step_finish",
            part: {
              type: "step-finish",
              reason: "error",
              error: { name: "ProviderAuthError", data: { message: "Unauthorized", statusCode: 401 } },
            },
          }),
        ],
        exitCode: 0,
        timedOut: false,
      },
      baseInvocation(),
    );
    expect(stepFinishAuthError).toMatchObject({ ok: false, errorCode: "missing-access" });

    // Effort suffix downgrade caught as model-mismatch
    const effortDowngrade = opencodeAdapter.parseOutput(
      {
        lines: [
          JSON.stringify({ type: "step_start", sessionID: "ses_effort" }),
          JSON.stringify({ type: "text", part: { type: "text", text: "ok" } }),
          JSON.stringify({
            type: "step_finish",
            part: {
              type: "step-finish",
              reason: "stop",
              model: "deepseek/deepseek-v4.1-flash-1017:low",
              cost: 0.001,
              tokens: { input: 10, output: 5, cache: { read: 0, write: 0 } },
            },
          }),
        ],
        exitCode: 0,
        timedOut: false,
      },
      baseInvocation({ effort: "high" }),
    );
    expect(effortDowngrade).toMatchObject({ ok: false, errorCode: "model-mismatch" });
  });
});
