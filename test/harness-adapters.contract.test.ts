/**
 * Shared contract test suite verifying all built-in harness adapters
 * (`claude-code`, `codex`, `antigravity`, `opencode`) through the unified
 * `HarnessRunner` and `HarnessAdapter` seams against representative and
 * captured CLI fixtures.
 */
import { describe, expect, it, vi } from "vitest";
import {
  createDefaultMultiHarnessRunner,
  getBuiltinHarnessAdapter,
  toSandcastleAgentProvider,
} from "../src/adapters/harness-adapters.ts";
import type { HarnessId } from "../src/core/harness-registry.ts";
import {
  createHarnessRunner,
  createMultiHarnessRunner,
  type HarnessCommandExecutor,
  type HarnessInvocation,
} from "../src/core/harness-runner.ts";
import { antigravitySignIn } from "./helpers/antigravity-sign-in.ts";
import { antigravityTranscript } from "./helpers/antigravity-transcripts.ts";

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "request_changes"] },
    findings: { type: "array", items: { type: "string" } },
  },
  required: ["verdict", "findings"],
  additionalProperties: false,
} as const;

interface HarnessFixtureSpec {
  readonly id: HarnessId;
  readonly modelId: string;
  readonly normalizedAnsweringModel: string;
  readonly substitutedModel: string;
  readonly apiKeyVar: string;
  readonly subscriptionVar?: string;
  /** A valid subscription credential, for harnesses that check its shape. */
  readonly subscriptionValue?: string;
  readonly expectedExtraEnvKeys?: readonly string[];
  readonly expectedMaxTurnsEnforcement: "client-flag" | "not-supported";
  readonly expectedMaxBudgetEnforcement: "client-flag" | "not-supported";
  readonly expectedTimeoutEnforcement: "orchestrator-abort" | "orchestrator-and-client-flag";
  readonly successLines: (answeringModel: string, answerText: string) => readonly string[];
  readonly initOnlyLines: (requestedModel: string, answerText: string) => readonly string[];
  readonly authErrorLines: readonly string[];
  readonly modelUnavailableLines: readonly string[];
  readonly providerErrorLines: readonly string[];
  readonly malformedLines: readonly string[];
  readonly expectedUsage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadInputTokens: number;
    readonly cacheCreationInputTokens: number;
    readonly totalTokens: number;
    readonly reasoningTokens?: number;
    readonly reportedCostUsd?: number;
  };
  readonly expectedProbeFlag: string;
  readonly expectedReviewReadOnlyFlag: string;
  readonly expectedSchemaFlag?: string;
  readonly expectedWorkFlag: string;
}

const HARNESS_FIXTURES: readonly HarnessFixtureSpec[] = [
  {
    id: "claude-code",
    modelId: "claude-opus-5-5",
    normalizedAnsweringModel: "claude-opus-5-5-20261101[1m]",
    substitutedModel: "claude-sonnet-5-5",
    apiKeyVar: "ANTHROPIC_API_KEY",
    subscriptionVar: "CLAUDE_CODE_OAUTH_TOKEN",
    expectedMaxTurnsEnforcement: "client-flag",
    expectedMaxBudgetEnforcement: "client-flag",
    expectedTimeoutEnforcement: "orchestrator-abort",
    successLines: (answeringModel, answerText) => [
      JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5-5", claude_code_version: "2.1.345", session_id: "c-1" }),
      JSON.stringify({
        type: "assistant",
        message: { model: answeringModel, role: "assistant", content: [{ type: "text", text: answerText }] },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 1,
        result: answerText,
        total_cost_usd: 0.015,
        modelUsage: {
          [answeringModel]: {
            inputTokens: 500,
            outputTokens: 120,
            cacheReadInputTokens: 300,
            cacheCreationInputTokens: 80,
            costUSD: 0.015,
          },
        },
      }),
    ],
    initOnlyLines: (requestedModel, answerText) => [
      JSON.stringify({ type: "system", subtype: "init", model: requestedModel, claude_code_version: "2.1.345" }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: answerText }),
    ],
    authErrorLines: [
      JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5-5", claude_code_version: "2.1.345" }),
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
        api_error_status: 401,
        api_error_type: "authentication_error",
        result: "Failed to authenticate. API Error: 401 OAuth access token is invalid.",
      }),
    ],
    modelUnavailableLines: [
      JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5-5" }),
      JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        api_error_type: "not_found_error",
        result: "API Error: 404 model: claude-opus-5-5",
      }),
    ],
    providerErrorLines: [
      JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5-5" }),
      JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        api_error_type: "overloaded_error",
        result: "API Error: 529 overloaded",
      }),
    ],
    malformedLines: [
      JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5-5" }),
      '{"type":"result","subtype":"success",',
    ],
    expectedUsage: {
      inputTokens: 500,
      outputTokens: 120,
      cacheReadInputTokens: 300,
      cacheCreationInputTokens: 80,
      totalTokens: 1000,
      reportedCostUsd: 0.015,
    },
    expectedProbeFlag: "--strict-mcp-config",
    expectedReviewReadOnlyFlag: "--permission-mode plan",
    expectedSchemaFlag: "--json-schema",
    expectedWorkFlag: "--dangerously-skip-permissions",
  },
  {
    id: "codex",
    modelId: "gpt-6.2-sol",
    normalizedAnsweringModel: "gpt-6.2-sol-2026-10-01",
    substitutedModel: "gpt-6.2-mini",
    apiKeyVar: "CODEX_API_KEY",
    subscriptionVar: "CODEX_ACCESS_TOKEN",
    expectedMaxTurnsEnforcement: "not-supported",
    expectedMaxBudgetEnforcement: "not-supported",
    expectedTimeoutEnforcement: "orchestrator-abort",
    successLines: (answeringModel, answerText) => [
      JSON.stringify({ type: "thread.started", thread_id: "thr-1", cli_version: "0.173.0" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_0", type: "agent_message", model: answeringModel, text: answerText },
      }),
      JSON.stringify({
        type: "turn.completed",
        model: answeringModel,
        usage: { input_tokens: 800, cached_input_tokens: 300, output_tokens: 120 },
        total_cost_usd: 0.012,
      }),
    ],
    initOnlyLines: (_requestedModel, answerText) => [
      JSON.stringify({ type: "thread.started", thread_id: "thr-1" }),
      JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: answerText } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }),
    ],
    authErrorLines: [
      JSON.stringify({ type: "error", code: "invalid_api_key", message: "authentication failed: invalid API key" }),
    ],
    modelUnavailableLines: [
      JSON.stringify({ type: "thread.started", thread_id: "thr-1" }),
      JSON.stringify({
        type: "turn.failed",
        error: { code: "model_not_found", message: "The model `gpt-6.2-sol` does not exist or you do not have access to it." },
      }),
    ],
    providerErrorLines: [
      JSON.stringify({ type: "thread.started", thread_id: "thr-1" }),
      JSON.stringify({ type: "turn.failed", error: { message: "upstream overloaded, please retry" } }),
    ],
    malformedLines: [
      JSON.stringify({ type: "thread.started", thread_id: "thr-1" }),
      "plain text instead of JSONL",
    ],
    expectedUsage: {
      inputTokens: 500,
      outputTokens: 120,
      cacheReadInputTokens: 300,
      cacheCreationInputTokens: 0,
      totalTokens: 920,
      reportedCostUsd: 0.012,
    },
    expectedProbeFlag: "-s read-only",
    expectedReviewReadOnlyFlag: "-s read-only",
    expectedSchemaFlag: "--output-schema",
    expectedWorkFlag: "--dangerously-bypass-approvals-and-sandbox",
  },
  {
    id: "antigravity",
    modelId: "gemini-4-neon",
    normalizedAnsweringModel: "models/gemini-4-neon-high",
    substitutedModel: "gemini-4-flash",
    apiKeyVar: "GEMINI_API_KEY",
    subscriptionVar: "ANTIGRAVITY_OAUTH_TOKEN",
    subscriptionValue: antigravitySignIn(),
    expectedMaxTurnsEnforcement: "not-supported",
    expectedMaxBudgetEnforcement: "not-supported",
    expectedTimeoutEnforcement: "orchestrator-and-client-flag",
    successLines: (answeringModel, answerText) => [
      JSON.stringify({ event: "init", conversation_id: "agy-1", init: { model: "gemini-4-neon" } }),
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "agy-1",
          status: "SUCCESS",
          response: answerText,
          num_turns: 1,
          usage: { input_tokens: 500, output_tokens: 120, thinking_tokens: 40, cache_read_tokens: 300, total_tokens: 620 },
        },
      }),
      JSON.stringify({ event: "sandcastle.answering_model", conversation_id: "agy-1", models: [answeringModel] }),
    ],
    initOnlyLines: (requestedModel, answerText) => [
      JSON.stringify({ event: "init", conversation_id: "agy-1", init: { model: requestedModel } }),
      JSON.stringify({ event: "result", result: { conversation_id: "agy-1", status: "SUCCESS", response: answerText } }),
    ],
    authErrorLines: antigravityTranscript("bad-key"),
    modelUnavailableLines: antigravityTranscript("bad-model"),
    providerErrorLines: [
      JSON.stringify({ event: "init", conversation_id: "agy-1", init: { model: "gemini-4-neon" } }),
      JSON.stringify({ event: "result", result: { conversation_id: "agy-1", status: "ERROR", response: "", error: "503 backend unavailable" } }),
    ],
    malformedLines: [
      JSON.stringify({ event: "init", conversation_id: "agy-1", init: { model: "gemini-4-neon" } }),
      "<html>502 Bad Gateway</html>",
    ],
    expectedUsage: {
      inputTokens: 500,
      outputTokens: 120,
      cacheReadInputTokens: 300,
      cacheCreationInputTokens: 0,
      reasoningTokens: 40,
      totalTokens: 920,
    },
    expectedProbeFlag: "--disable-slash-commands",
    expectedReviewReadOnlyFlag: '"deny":["command(*)","write_file(*)"',
    expectedSchemaFlag: "--json-schema",
    expectedWorkFlag: "--mode auto",
  },
  {
    id: "opencode",
    modelId: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    normalizedAnsweringModel: "deepseek/deepseek-v4.1-flash-1017",
    substitutedModel: "openrouter/qwen/qwen3-coder",
    apiKeyVar: "OPENROUTER_API_KEY",
    expectedExtraEnvKeys: ["OPENCODE_CONFIG_CONTENT", "OPENCODE_DISABLE_AUTOUPDATE"],
    expectedMaxTurnsEnforcement: "not-supported",
    expectedMaxBudgetEnforcement: "not-supported",
    expectedTimeoutEnforcement: "orchestrator-abort",
    successLines: (answeringModel, answerText) => [
      JSON.stringify({
        type: "step_start",
        sessionID: "ses-oc-1",
        version: "2.6.3",
        part: { type: "step-start", messageID: "msg-1" },
      }),
      JSON.stringify({
        type: "text",
        sessionID: "ses-oc-1",
        part: { type: "text", messageID: "msg-1", text: answerText },
      }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "ses-oc-1",
        part: {
          type: "step-finish",
          messageID: "msg-1",
          reason: "stop",
          model: answeringModel,
          cost: 0.0042,
          tokens: {
            input: 500,
            output: 120,
            cache: { read: 300, write: 80 },
          },
        },
      }),
    ],
    initOnlyLines: (requestedModel, answerText) => [
      JSON.stringify({
        type: "step_start",
        sessionID: "ses-oc-1",
        part: { type: "step-start", model: requestedModel },
      }),
      JSON.stringify({
        type: "text",
        sessionID: "ses-oc-1",
        part: { type: "text", text: answerText },
      }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "ses-oc-1",
        part: { type: "step-finish", reason: "stop", cost: 0.001, tokens: { input: 10, output: 5 } },
      }),
    ],
    authErrorLines: [
      JSON.stringify({
        type: "error",
        sessionID: "ses-oc-1",
        error: { name: "ProviderAuthError", data: { message: "Invalid OpenRouter API key", statusCode: 401 } },
      }),
    ],
    modelUnavailableLines: [
      JSON.stringify({
        type: "error",
        sessionID: "ses-oc-1",
        error: {
          name: "APIError",
          data: {
            message: "Not Found",
            statusCode: 404,
            responseBody: JSON.stringify({
              error: { message: "No endpoints found matching your data policy (Zero Data Retention).", code: 404 },
            }),
          },
        },
      }),
    ],
    providerErrorLines: [
      JSON.stringify({
        type: "error",
        sessionID: "ses-oc-1",
        error: { name: "APIError", data: { message: "503 upstream provider overloaded", statusCode: 503 } },
      }),
    ],
    malformedLines: [
      JSON.stringify({ type: "step_start", sessionID: "ses-oc-1", part: { type: "step-start" } }),
      '{"type":"step_finish","part":',
    ],
    expectedUsage: {
      inputTokens: 500,
      outputTokens: 120,
      cacheReadInputTokens: 300,
      cacheCreationInputTokens: 80,
      totalTokens: 1000,
      reportedCostUsd: 0.0042,
    },
    expectedProbeFlag: "--agent plan",
    expectedReviewReadOnlyFlag: "--agent plan",
    expectedWorkFlag: "--agent build",
  },
];

const invocationFor = (
  spec: HarnessFixtureSpec,
  overrides: Partial<HarnessInvocation> = {},
): HarnessInvocation => ({
  harness: spec.id,
  mode: "implement",
  modelId: spec.modelId,
  prompt: "UNIQUE_PROMPT_MARKER_NEVER_IN_ARGV",
  credentialMode: "api-key",
  env: { [spec.apiKeyVar]: "SECRET_VALUE_NEVER_IN_ARGV" },
  limits: { timeoutMs: 120_000, maxTurns: 25, maxBudgetUsd: 3 },
  ...overrides,
});

describe.each(HARNESS_FIXTURES)("harness adapter contract: $id", (spec) => {
  const adapter = getBuiltinHarnessAdapter(spec.id);
  if (adapter === undefined) {
    throw new Error(`Missing built-in adapter for ${spec.id}`);
  }

  it("constructs distinct probe, implement/fix, and read-only schema-enforced review commands with stdin prompt delivery", () => {
    const probe = adapter.prepareCommand(invocationFor(spec, { mode: "probe" }));
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.prepared.command).toContain(spec.expectedProbeFlag);
      expect(probe.prepared.command).not.toContain("UNIQUE_PROMPT_MARKER_NEVER_IN_ARGV");
      expect(probe.prepared.command).not.toContain("SECRET_VALUE_NEVER_IN_ARGV");
      expect(probe.prepared.stdin).toContain("UNIQUE_PROMPT_MARKER_NEVER_IN_ARGV");
      expect(probe.prepared.captureSessions).toBe(false);
      expect(probe.prepared.limitReport).toEqual({
        timeoutMs: 120_000,
        timeoutEnforcement: spec.expectedTimeoutEnforcement,
        maxTurns: 25,
        maxTurnsEnforcement: spec.expectedMaxTurnsEnforcement,
        maxBudgetUsd: 3,
        maxBudgetUsdEnforcement: spec.expectedMaxBudgetEnforcement,
      });
    }

    for (const workMode of ["implement", "fix"] as const) {
      const work = adapter.prepareCommand(invocationFor(spec, { mode: workMode }));
      expect(work.ok).toBe(true);
      if (work.ok) {
        expect(work.prepared.command).toContain(spec.expectedWorkFlag);
        expect(work.prepared.stdin).toContain("UNIQUE_PROMPT_MARKER_NEVER_IN_ARGV");
      }
    }

    const review = adapter.prepareCommand(
      invocationFor(spec, { mode: "review", effort: "high", outputSchema: REVIEW_SCHEMA }),
    );
    expect(review.ok).toBe(true);
    if (review.ok) {
      expect(review.prepared.command).toContain(spec.expectedReviewReadOnlyFlag);
      if (spec.expectedSchemaFlag !== undefined) {
        expect(review.prepared.command).toContain(spec.expectedSchemaFlag);
      }
      expect(review.prepared.command).not.toContain(spec.expectedWorkFlag);
    }
  });

  it("enforces strict credential exclusivity with zero execution on missing, ambiguous, wrong-mode, or leaked creds", async () => {
    const executor = vi.fn<HarnessCommandExecutor>();
    const runner = createHarnessRunner(adapter, executor);

    // Missing credential
    expect(await runner.run(invocationFor(spec, { env: {} }))).toMatchObject({ ok: false, errorCode: "missing-access" });

    // Empty credential
    expect(await runner.run(invocationFor(spec, { env: { [spec.apiKeyVar]: "  " } }))).toMatchObject({
      ok: false,
      errorCode: "missing-access",
    });

    // GitHub token leak (even empty)
    expect(
      await runner.run(invocationFor(spec, { env: { [spec.apiKeyVar]: "dummy", GH_TOKEN: "" } })),
    ).toMatchObject({ ok: false, errorCode: "missing-access" });

    if (spec.subscriptionVar !== undefined) {
      // Ambiguous dual credentials
      expect(
        await runner.run(
          invocationFor(spec, {
            env: { [spec.apiKeyVar]: "dummy-a", [spec.subscriptionVar]: "dummy-b" },
          }),
        ),
      ).toMatchObject({ ok: false, errorCode: "missing-access" });

      // Wrong credential for requested mode (refuse silent fallback)
      expect(
        await runner.run(
          invocationFor(spec, {
            credentialMode: "subscription",
            env: { [spec.apiKeyVar]: "dummy-a" },
          }),
        ),
      ).toMatchObject({ ok: false, errorCode: "missing-access" });

      // Valid subscription mode succeeds at prepareCommand
      const validSub = adapter.prepareCommand(
        invocationFor(spec, {
          credentialMode: "subscription",
          env: { [spec.subscriptionVar]: spec.subscriptionValue ?? "dummy-sub" },
        }),
      );
      expect(validSub.ok).toBe(true);
    } else {
      // OpenCode explicitly refuses subscription mode
      expect(
        await runner.run(
          invocationFor(spec, {
            credentialMode: "subscription",
            env: { [spec.apiKeyVar]: "dummy-a" },
          }),
        ),
      ).toMatchObject({ ok: false, errorCode: "missing-access" });
    }

    expect(executor).not.toHaveBeenCalled();
  });

  it("verifies normalised answering model, extracts token usage/cost, and rejects silent substitution or missing model evidence", async () => {
    const validJson = JSON.stringify({ verdict: "approve", findings: [] });
    const runner = createHarnessRunner(adapter, async () =>
      Promise.resolve({
        lines: spec.successLines(spec.normalizedAnsweringModel, validJson),
        exitCode: 0,
        timedOut: false,
        durationMs: 180,
      }),
    );

    const ok = await runner.run(
      invocationFor(spec, { mode: "review", effort: "high", outputSchema: REVIEW_SCHEMA }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.output).toBe(validJson);
      expect(ok.structuredOutput).toEqual({ verdict: "approve", findings: [] });
      expect(ok.usage).toMatchObject(spec.expectedUsage);
      expect(ok.evidence.answeredBy).toContain(spec.normalizedAnsweringModel);
    }

    // Silent substitution fails fast
    const swapped = adapter.parseOutput(
      { lines: spec.successLines(spec.substitutedModel, "ok"), exitCode: 0, timedOut: false },
      invocationFor(spec),
    );
    expect(swapped).toMatchObject({ ok: false, errorCode: "model-mismatch" });

    // Init-only echo without answering model fails verification
    const initOnly = adapter.parseOutput(
      { lines: spec.initOnlyLines(spec.modelId, "ok"), exitCode: 0, timedOut: false },
      invocationFor(spec),
    );
    expect(initOnly).toMatchObject({ ok: false, errorCode: "malformed-result" });
  });

  it("classifies missing-access, model-unavailable, provider-error, malformed-result, and timeout consistently", async () => {
    // Structured auth failure even with exitCode 0
    expect(
      adapter.parseOutput({ lines: spec.authErrorLines, exitCode: 0, timedOut: false }, invocationFor(spec)),
    ).toMatchObject({ ok: false, errorCode: "missing-access" });

    // Model unavailable
    expect(
      adapter.parseOutput({ lines: spec.modelUnavailableLines, exitCode: 1, timedOut: false }, invocationFor(spec)),
    ).toMatchObject({ ok: false, errorCode: "model-unavailable" });

    // Provider error even on exit code 0
    expect(
      adapter.parseOutput({ lines: spec.providerErrorLines, exitCode: 0, timedOut: false }, invocationFor(spec)),
    ).toMatchObject({ ok: false, errorCode: "provider-error" });

    // Correct answer paired with non-zero exit code -> provider-error
    expect(
      adapter.parseOutput(
        { lines: spec.successLines(spec.normalizedAnsweringModel, "ok"), exitCode: 2, timedOut: false },
        invocationFor(spec),
      ),
    ).toMatchObject({ ok: false, errorCode: "provider-error" });

    // Malformed stream output
    expect(
      adapter.parseOutput({ lines: spec.malformedLines, exitCode: 0, timedOut: false }, invocationFor(spec)),
    ).toMatchObject({ ok: false, errorCode: "malformed-result" });

    // Non-JSON text when outputSchema is required -> malformed-result
    expect(
      adapter.parseOutput(
        { lines: spec.successLines(spec.normalizedAnsweringModel, "not valid json"), exitCode: 0, timedOut: false },
        invocationFor(spec, { mode: "review", effort: "high", outputSchema: REVIEW_SCHEMA }),
      ),
    ).toMatchObject({ ok: false, errorCode: "malformed-result" });

    // Wall-clock timeout enforcement via HarnessRunner
    const hangingRunner = createHarnessRunner(
      adapter,
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({ lines: [], exitCode: 0, timedOut: false });
          }, 5_000);
        }),
    );
    expect(
      await hangingRunner.run(invocationFor(spec, { limits: { timeoutMs: 30, maxTurns: 1, maxBudgetUsd: 0.5 } })),
    ).toMatchObject({ ok: false, errorCode: "timeout" });
  });

  it("bridges cleanly to a Sandcastle AgentProvider and parses stream lines", () => {
    const bridged = toSandcastleAgentProvider(adapter, invocationFor(spec, { mode: "probe" }));
    expect(bridged.ok).toBe(true);
    if (!bridged.ok) return;
    expect(bridged.provider.name).toBe(spec.id);
    expect(bridged.provider.captureSessions).toBe(false);
    expect(bridged.provider.env).toMatchObject({ [spec.apiKeyVar]: "SECRET_VALUE_NEVER_IN_ARGV" });
    expect(new Set(Object.keys(bridged.provider.env))).toEqual(
      new Set([spec.apiKeyVar, ...(spec.expectedExtraEnvKeys ?? [])]),
    );

    const built = bridged.provider.buildPrintCommand({ prompt: "probe prompt", dangerouslySkipPermissions: false });
    expect(built.stdin).toContain("probe prompt");

    const parsedEvents = spec.successLines(spec.normalizedAnsweringModel, "hello").flatMap((line) =>
      bridged.provider.parseStreamLine(line),
    );
    expect(parsedEvents.some((event) => event.type === "result" && event.result === "hello")).toBe(true);

    // Bridge refuses invalid credentials too
    const refused = toSandcastleAgentProvider(adapter, invocationFor(spec, { env: {} }));
    expect(refused).toMatchObject({ ok: false, errorCode: "missing-access" });
  });
});

describe("createDefaultMultiHarnessRunner", () => {
  it("dispatches across all four built-in harnesses and cleanly rejects unregistered harnesses", async () => {
    const multi = createDefaultMultiHarnessRunner(async (prepared) => {
      const spec = HARNESS_FIXTURES.find((entry) => entry.id === prepared.harness);
      if (spec === undefined) {
        return Promise.resolve({ lines: [], exitCode: 1, timedOut: false });
      }
      return Promise.resolve({
        lines: spec.successLines(spec.normalizedAnsweringModel, `ok:${spec.id}`),
        exitCode: 0,
        timedOut: false,
      });
    });

    for (const spec of HARNESS_FIXTURES) {
      const res = await multi.run(invocationFor(spec, { effort: "high" }));
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.output).toBe(`ok:${spec.id}`);
    }

    const partial = createMultiHarnessRunner({}, async () =>
      Promise.resolve({ lines: [], exitCode: 0, timedOut: false }),
    );
    const unregistered = await partial.run({
      harness: "opencode",
      mode: "probe",
      modelId: "openrouter/deepseek/deepseek-v4.1-flash-1017",
      prompt: "ping",
      credentialMode: "api-key",
      env: { OPENROUTER_API_KEY: "dummy" },
      limits: { timeoutMs: 60_000, maxTurns: 1, maxBudgetUsd: 0.5 },
    });
    expect(unregistered).toMatchObject({ ok: false, errorCode: "provider-error" });
  });
});
