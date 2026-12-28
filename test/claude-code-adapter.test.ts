import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { createHarnessRunner, type HarnessCommandExecutor, type HarnessInvocation } from "../src/core/harness-runner.ts";
import { CLAUDE_PROBE_ARGS, claudeCodeAdapter } from "../src/adapters/claude-code.ts";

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
  harness: "claude-code",
  mode: "implement",
  modelId: "claude-opus-5-5",
  prompt: "Implement the requested change.",
  credentialMode: "api-key",
  env: { ANTHROPIC_API_KEY: "dummy-claude-api-key" },
  limits: { timeoutMs: 120_000, maxTurns: 50, maxBudgetUsd: 5 },
  ...overrides,
});

describe("claudeCodeAdapter", () => {
  it("constructs probe commands disabling tools, MCP, and session persistence with native turn/budget caps", () => {
    const prepared = claudeCodeAdapter.prepareCommand(
      baseInvocation({
        mode: "probe",
        modelId: "claude-fable-5-2",
        credentialMode: "subscription",
        env: { CLAUDE_CODE_OAUTH_TOKEN: "dummy-oauth-token" },
        effort: "high",
        limits: { timeoutMs: 120_000, maxTurns: 1, maxBudgetUsd: 0.5 },
      }),
    );

    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.prepared.captureSessions).toBe(false);
    expect(prepared.prepared.env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "dummy-oauth-token" });
    expect(prepared.prepared.stdin).toBe("Implement the requested change.");
    expect(prepared.prepared.command).toContain("--model 'claude-fable-5-2'");
    expect(prepared.prepared.command).toContain("--output-format stream-json");
    expect(prepared.prepared.command).toContain("--effort high");
    expect(prepared.prepared.command).toContain("--max-turns 1");
    expect(prepared.prepared.command).toContain("--max-budget-usd 0.5");
    for (const arg of CLAUDE_PROBE_ARGS) {
      expect(prepared.prepared.command).toContain(arg === "" ? "''" : arg);
    }
    expect(prepared.prepared.command).not.toContain("--fallback-model");
    expect(prepared.prepared.command).not.toContain("--bare");
    expect(prepared.prepared.command).not.toContain("dummy-oauth-token");
    expect(prepared.prepared.limitReport).toEqual({
      timeoutMs: 120_000,
      timeoutEnforcement: "orchestrator-abort",
      maxTurns: 1,
      maxTurnsEnforcement: "client-flag",
      maxBudgetUsd: 0.5,
      maxBudgetUsdEnforcement: "client-flag",
    });
  });

  it("constructs unattended implement/fix commands and read-only plan review commands with native JSON schema", () => {
    const impl = claudeCodeAdapter.prepareCommand(baseInvocation({ mode: "implement" }));
    expect(impl.ok).toBe(true);
    if (impl.ok) {
      expect(impl.prepared.command).toContain("--dangerously-skip-permissions");
      expect(impl.prepared.command).not.toContain("--tools");
      expect(impl.prepared.command).not.toContain("--permission-mode plan");
    }

    const review = claudeCodeAdapter.prepareCommand(
      baseInvocation({
        mode: "review",
        modelId: "claude-fable-5-2",
        effort: "high",
        outputSchema: REVIEW_SCHEMA,
      }),
    );
    expect(review.ok).toBe(true);
    if (review.ok) {
      expect(review.prepared.command).toContain("--permission-mode plan");
      expect(review.prepared.command).not.toContain("--dangerously-skip-permissions");
      expect(review.prepared.command).toContain("--no-session-persistence");
      expect(review.prepared.command).toContain("--json-schema");
      expect(review.prepared.command).toContain(JSON.stringify(REVIEW_SCHEMA));
      // Reviewers read the checkout, so they keep their tools.
      expect(review.prepared.command).not.toContain("--tools");
      expect(review.prepared.command).not.toContain("--strict-mcp-config");
    }
  });

  it("runs pr-writer in plan mode with no built-in tools or MCP servers, passing the empty --tools value through the shell", () => {
    const prWriter = claudeCodeAdapter.prepareCommand(
      baseInvocation({ mode: "pr-writer", modelId: "claude-haiku-5-5", outputSchema: REVIEW_SCHEMA }),
    );
    expect(prWriter.ok).toBe(true);
    if (!prWriter.ok) return;

    // Let a real shell split the command, so a dropped empty argument would shift the next flag into its place.
    const printArgs = `claude() { for arg in "$@"; do printf '%s\\n' "$arg"; done; }`;
    const argv = execFileSync("sh", ["-c", `${printArgs}\n${prWriter.prepared.command}`], { encoding: "utf8" }).split("\n");
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    expect(argv).toContain("--tools");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).toContain("--no-session-persistence");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("plan");
    expect(argv[argv.indexOf("--json-schema") + 1]).toBe(JSON.stringify(REVIEW_SCHEMA));
    expect(argv).not.toContain("--dangerously-skip-permissions");
  });

  it("refuses ambiguous dual credentials with zero execution", async () => {
    const executor = vi.fn<HarnessCommandExecutor>();
    const runner = createHarnessRunner(claudeCodeAdapter, executor);
    const result = await runner.run(
      baseInvocation({
        env: { ANTHROPIC_API_KEY: "dummy-key", CLAUDE_CODE_OAUTH_TOKEN: "dummy-sub" },
      }),
    );
    expect(result).toMatchObject({ ok: false, errorCode: "missing-access" });
    expect(executor).not.toHaveBeenCalled();
  });

  it("extracts normalised usage, reported cost, structured output, and verifies dated/context-suffixed answering model", async () => {
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", model: "claude-fable-5-2", claude_code_version: "2.1.345", session_id: "sess-1" }),
      JSON.stringify({
        type: "assistant",
        message: {
          model: "claude-fable-5-2-20261101[1m]",
          role: "assistant",
          content: [{ type: "text", text: '{"verdict":"approve","findings":[]}' }],
        },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 2,
        result: '{"verdict":"approve","findings":[]}',
        structured_output: { verdict: "approve", findings: [] },
        total_cost_usd: 0.0425,
        modelUsage: {
          "claude-fable-5-2-20261101[1m]": {
            inputTokens: 1200,
            outputTokens: 350,
            cacheReadInputTokens: 800,
            cacheCreationInputTokens: 150,
            costUSD: 0.04,
          },
          "claude-haiku-5-5": {
            inputTokens: 100,
            outputTokens: 25,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            costUSD: 0.0025,
          },
        },
      }),
    ];

    const runner = createHarnessRunner(claudeCodeAdapter, async () =>
      Promise.resolve({ lines, exitCode: 0, timedOut: false, durationMs: 420 }),
    );

    const result = await runner.run(
      baseInvocation({ mode: "review", modelId: "claude-fable-5-2", outputSchema: REVIEW_SCHEMA }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output).toBe('{"verdict":"approve","findings":[]}');
    expect(result.structuredOutput).toEqual({ verdict: "approve", findings: [] });
    expect(result.evidence).toEqual({
      clientVersion: "2.1.345",
      sessionId: "sess-1",
      answeredBy: ["claude-fable-5-2-20261101[1m]"],
      usageFor: ["claude-fable-5-2-20261101[1m]", "claude-haiku-5-5"],
      turns: 2,
    });
    expect(result.usage).toEqual({
      inputTokens: 1300,
      outputTokens: 375,
      cacheReadInputTokens: 800,
      cacheCreationInputTokens: 150,
      totalTokens: 2625,
      reportedCostUsd: 0.0425,
      byModel: [
        {
          modelId: "claude-fable-5-2-20261101[1m]",
          inputTokens: 1200,
          outputTokens: 350,
          cacheReadInputTokens: 800,
          cacheCreationInputTokens: 150,
          totalTokens: 2500,
          reportedCostUsd: 0.04,
        },
        {
          modelId: "claude-haiku-5-5",
          inputTokens: 100,
          outputTokens: 25,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          totalTokens: 125,
          reportedCostUsd: 0.0025,
        },
      ],
    });
  });

  it("classifies captured rejected-credential output (with subtype success + is_error true) as missing-access", () => {
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", model: "claude-haiku-5-5", claude_code_version: "2.1.345" }),
      JSON.stringify({
        type: "assistant",
        message: { model: "<synthetic>", content: [{ type: "text", text: "Failed to authenticate. API Error: 401 OAuth access token is invalid." }] },
        api_error_status: 401,
        api_error_type: "authentication_error",
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        modelUsage: {},
        total_cost_usd: 0,
        api_error_status: 401,
        api_error_type: "authentication_error",
        result: "Failed to authenticate. API Error: 401 OAuth access token is invalid.",
      }),
    ];

    const result = claudeCodeAdapter.parseOutput(
      { lines, exitCode: 0, timedOut: false },
      baseInvocation({ modelId: "claude-haiku-5-5" }),
    );
    expect(result).toMatchObject({
      ok: false,
      errorCode: "missing-access",
    });
  });
});
