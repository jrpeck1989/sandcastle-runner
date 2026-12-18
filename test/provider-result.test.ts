import { describe, expect, it } from "vitest";
import { checkAnsweringModel, readClientEvidence } from "../src/core/live-evidence.ts";
import { PROBE_ANSWER } from "../src/core/probe-prompt.ts";
import { classifyProbe, finalResult } from "../src/core/provider-result.ts";

describe("provider result classification and answering-model verification", () => {
  it("classifies Claude Code, Codex, Antigravity, and OpenCode success and error payloads even on exit 0", () => {
    // Claude Code success + provider error exiting 0
    expect(
      classifyProbe(
        "claude-code",
        {
          lines: [JSON.stringify({ type: "result", subtype: "success", is_error: false, result: PROBE_ANSWER })],
          exitCode: 0,
          timedOut: false,
        },
        PROBE_ANSWER,
      ),
    ).toEqual({ ok: true, answer: PROBE_ANSWER });

    expect(
      classifyProbe(
        "claude-code",
        {
          lines: [JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_type: "overloaded_error", result: "overloaded" })],
          exitCode: 0,
          timedOut: false,
        },
        PROBE_ANSWER,
      ),
    ).toMatchObject({ ok: false, failure: "provider-error" });

    // Codex success + model-unavailable
    expect(
      classifyProbe(
        "codex",
        {
          lines: [
            JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: PROBE_ANSWER } }),
            JSON.stringify({ type: "turn.completed" }),
          ],
          exitCode: 0,
          timedOut: false,
        },
        PROBE_ANSWER,
      ),
    ).toEqual({ ok: true, answer: PROBE_ANSWER });

    expect(
      classifyProbe(
        "codex",
        {
          lines: [JSON.stringify({ type: "turn.failed", error: { message: "model gpt-99 not found" } })],
          exitCode: 0,
          timedOut: false,
        },
        PROBE_ANSWER,
      ),
    ).toMatchObject({ ok: false, failure: "model-unavailable" });

    // Antigravity success + AGY_ERROR auth error
    expect(
      classifyProbe(
        "antigravity",
        {
          lines: [JSON.stringify({ type: "result", status: "success", response: PROBE_ANSWER })],
          exitCode: 0,
          timedOut: false,
        },
        PROBE_ANSWER,
      ),
    ).toEqual({ ok: true, answer: PROBE_ANSWER });

    expect(
      classifyProbe(
        "antigravity",
        {
          lines: ['AGY_ERROR {"code":"UNAUTHENTICATED","message":"401 invalid api key"}'],
          exitCode: 0,
          timedOut: false,
        },
        PROBE_ANSWER,
      ),
    ).toMatchObject({ ok: false, failure: "missing-access" });

    // OpenCode success + error
    expect(
      classifyProbe(
        "opencode",
        {
          lines: [
            JSON.stringify({ type: "step_start", sessionID: "s1" }),
            JSON.stringify({ type: "text", part: { text: PROBE_ANSWER } }),
            JSON.stringify({ type: "step_finish", part: { model: "openrouter/deepseek/deepseek-v4.1-flash-1017" } }),
          ],
          exitCode: 0,
          timedOut: false,
        },
        PROBE_ANSWER,
      ),
    ).toEqual({ ok: true, answer: PROBE_ANSWER });

    expect(
      classifyProbe(
        "opencode",
        {
          lines: [JSON.stringify({ type: "error", error: { message: "model not found on ZDR endpoints" } })],
          exitCode: 0,
          timedOut: false,
        },
        PROBE_ANSWER,
      ),
    ).toMatchObject({ ok: false, failure: "model-unavailable" });
  });

  it("extracts answering model evidence and rejects silent model substitution across harnesses", () => {
    const claudeLines = [
      JSON.stringify({ type: "system", subtype: "init", claude_code_version: "2.1.345" }),
      JSON.stringify({ type: "assistant", message: { model: "<synthetic>" } }),
      JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5-20261101[1m]" } }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: PROBE_ANSWER, num_turns: 1, total_cost_usd: 0.02 }),
    ];

    expect(readClientEvidence("claude-code", claudeLines)).toEqual({
      clientVersion: "2.1.345",
      answeredBy: ["claude-opus-5-5-20261101[1m]"],
      usageFor: [],
      turns: 1,
      costUsd: 0.02,
    });
    expect(checkAnsweringModel("claude-code", claudeLines, "claude-opus-5-5").ok).toBe(true);
    expect(checkAnsweringModel("claude-code", claudeLines, "claude-fable-5-2")).toMatchObject({
      ok: false,
      failure: "model-mismatch",
    });

    // OpenCode normalises openrouter/ prefix
    const opencodeLines = [
      JSON.stringify({ type: "step_finish", part: { model: "deepseek/deepseek-v4.1-flash-1017", cost: 0.001 } }),
    ];
    expect(checkAnsweringModel("opencode", opencodeLines, "openrouter/deepseek/deepseek-v4.1-flash-1017").ok).toBe(true);

    // Antigravity normalises effort suffix
    const agyLines = [
      JSON.stringify({ type: "init", model: "gemini-4-neon-high" }),
      JSON.stringify({ type: "result", status: "success", response: PROBE_ANSWER }),
    ];
    expect(checkAnsweringModel("antigravity", agyLines, "gemini-4-neon").ok).toBe(true);
  });

  it("unifies model evidence extraction and matching across OpenCode, Codex, and Antigravity formats (SPEC-5)", () => {
    // OpenCode providerID/modelID and metadata.openrouter.model
    const ocProviderModelLines = [
      JSON.stringify({ type: "step_finish", part: { providerID: "openrouter", modelID: "deepseek/deepseek-v4.1-flash-1017", cost: 0.002 } }),
    ];
    expect(checkAnsweringModel("opencode", ocProviderModelLines, "openrouter/deepseek/deepseek-v4.1-flash-1017").ok).toBe(true);

    const ocMetaLines = [
      JSON.stringify({ type: "step_finish", part: { metadata: { openrouter: { model: "deepseek/deepseek-v4.1-flash-1017" } } } }),
    ];
    expect(checkAnsweringModel("opencode", ocMetaLines, "openrouter/deepseek/deepseek-v4.1-flash-1017").ok).toBe(true);

    // Codex item.model and response.model
    const codexItemLines = [
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok", model: "gpt-5.4-codex" } }),
    ];
    expect(checkAnsweringModel("codex", codexItemLines, "gpt-5.4-codex").ok).toBe(true);

    const codexResponseLines = [
      JSON.stringify({ type: "turn.completed", response: { model: "gpt-5.4-codex-20261101" } }),
    ];
    expect(checkAnsweringModel("codex", codexResponseLines, "gpt-5.4-codex").ok).toBe(true);

    // Antigravity message.model, stats.models, models/ prefix, and (high) parenthetical effort suffix
    const agyMessageLines = [
      JSON.stringify({ type: "assistant", message: { model: "models/gemini-4-neon (high)" } }),
    ];
    expect(checkAnsweringModel("antigravity", agyMessageLines, "gemini-4-neon").ok).toBe(true);

    const agyStatsLines = [
      JSON.stringify({ type: "result", status: "success", response: "ok", stats: { models: { "models/gemini-4-neon": { tokens: 10 } } } }),
    ];
    expect(checkAnsweringModel("antigravity", agyStatsLines, "gemini-4-neon").ok).toBe(true);
  });

  it("extracts Antigravity structured_output without response in finalResult (SPEC-9)", () => {
    const payload = { approved: true, summary: "LGTM", findings: [] };
    const result = finalResult("antigravity", [
      JSON.stringify({ type: "result", status: "success", structured_output: payload }),
    ]);
    expect(result).toEqual({
      kind: "answer",
      text: JSON.stringify(payload),
      structuredOutput: payload,
    });
  });
});
