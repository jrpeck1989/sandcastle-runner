import { describe, expect, it, vi } from "vitest";
import { createHarnessRunner, type HarnessCommandExecutor, type HarnessInvocation } from "../src/core/harness-runner.ts";
import { antigravityAdapter, parseAntigravityStreamLine } from "../src/adapters/antigravity.ts";
import { antigravitySignIn, FAKE_REFRESH_TOKEN } from "./helpers/antigravity-sign-in.ts";
import { antigravityTranscript, type AntigravityTranscript } from "./helpers/antigravity-transcripts.ts";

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
    expect(command).not.toContain('"deny"');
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
      event: "user",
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

  it("uses unattended auto mode for fix, and deny rules without plan mode for every read-only role", () => {
    const commandFor = (overrides: Partial<HarnessInvocation>): string => {
      const prepared = antigravityAdapter.prepareCommand(baseInvocation(overrides));
      if (!prepared.ok) throw new Error(prepared.detail);
      return prepared.prepared.command;
    };

    const fix = commandFor({ mode: "fix" });
    expect(fix).toContain("--mode auto");
    expect(fix).toContain("--dangerously-skip-permissions");
    expect(fix).not.toContain("--effort");

    for (const mode of ["probe", "review", "pr-writer"] as const) {
      const command = commandFor({ mode });
      expect(command).toContain('"permissions":{"deny":["command(*)","write_file(*)"');
      expect(command).toContain("--disable-slash-commands");
      expect(command).not.toContain("--mode ");
      expect(command).not.toContain("--dangerously-skip-permissions");
    }

    expect(commandFor({ mode: "review", outputSchema: REVIEW_SCHEMA })).toContain(
      `--json-schema '${JSON.stringify(REVIEW_SCHEMA)}'`,
    );
  });

  describe("in subscription mode", () => {
    const commandFor = (overrides: Partial<HarnessInvocation> = {}): string => {
      const prepared = antigravityAdapter.prepareCommand(
        baseInvocation({ credentialMode: "subscription", env: { ANTIGRAVITY_OAUTH_TOKEN: antigravitySignIn() }, ...overrides }),
      );
      if (!prepared.ok) throw new Error(prepared.detail);
      expect(prepared.prepared.env).toEqual({ ANTIGRAVITY_OAUTH_TOKEN: antigravitySignIn() });
      return prepared.prepared.command;
    };

    it("never selects the Gemini API provider, and keeps deny rules for read-only roles", () => {
      for (const mode of ["implement", "fix"] as const) {
        const command = commandFor({ mode, effort: "high" });
        expect(command).not.toContain("modelProvider");
        expect(command).not.toContain("--settings");
        expect(command).toContain("--effort high");
        expect(command).toContain("--mode auto --dangerously-skip-permissions");
      }
      for (const mode of ["probe", "review", "pr-writer"] as const) {
        const command = commandFor({ mode, outputSchema: REVIEW_SCHEMA });
        expect(command).not.toContain("modelProvider");
        expect(command).toContain(`--settings '{"permissions":{"deny":["command(*)","write_file(*)"`);
        expect(command).toContain("--disable-slash-commands");
        expect(command).toContain("--json-schema");
      }
    });

    it("signs in from the environment without putting the credential in the command", () => {
      const command = commandFor();
      expect(command).not.toContain(FAKE_REFRESH_TOKEN);
      expect(command).toContain("antigravity-oauth-token-unified");
      expect(command.indexOf("unset ANTIGRAVITY_OAUTH_TOKEN")).toBeGreaterThan(0);
      expect(command.indexOf("unset ANTIGRAVITY_OAUTH_TOKEN")).toBeLessThan(command.indexOf("agy --input-format"));
    });

    it("leaves the api-key command free of sign-in files", () => {
      expect(commandFor()).toContain("agy_auth");
      const apiKey = antigravityAdapter.prepareCommand(baseInvocation());
      expect(apiKey.ok && apiKey.prepared.command).not.toContain("agy_auth");
    });
  });

  it("refuses an API key in subscription mode with zero execution", async () => {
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

  const parse = (name: AntigravityTranscript, exitCode: number, overrides: Partial<HarnessInvocation> = {}) =>
    antigravityAdapter.parseOutput(
      { lines: antigravityTranscript(name), exitCode, timedOut: false },
      baseInvocation(overrides),
    );

  it("reads the answer, served model, and token usage from a real probe", () => {
    expect(parse("probe", 0, { mode: "probe" })).toMatchObject({
      ok: true,
      output: "ok\n",
      evidence: {
        sessionId: "00000000-0000-4000-8000-000000000001",
        answeredBy: ["gemini-4-neon"],
        usageFor: [],
        turns: 1,
      },
      // Thinking tokens are already part of the output tokens.
      usage: { inputTokens: 9206, outputTokens: 23, reasoningTokens: 21, cacheReadInputTokens: 0, totalTokens: 9229 },
    });
  });

  it("reads native structured output from a real review and the final answer from a real tool run", () => {
    expect(parse("review", 0, { mode: "review", effort: "high", outputSchema: REVIEW_SCHEMA })).toMatchObject({
      ok: true,
      structuredOutput: { verdict: "request_changes", findings: ["add.js:1 returns a - b instead of a + b."] },
      usage: { inputTokens: 11856, outputTokens: 1251, cacheReadInputTokens: 7114, totalTokens: 20221 },
    });
    expect(parse("implement", 0, { modelId: "gemini-4-hydrogen" })).toMatchObject({
      ok: true,
      output: "done\n",
      evidence: { answeredBy: ["gemini-4-hydrogen"] },
    });
  });

  it("uses the model's own JSON answer when agy asked it to fit the schema a second time", () => {
    const lines = antigravityTranscript("schema-retry");
    const agyVersion = lines.find((line) => line.includes('"event":"result"')) ?? "";
    expect(agyVersion).toContain('"title":"PR copy for #1 (branch b)"');

    const result = parse("schema-retry", 0, { mode: "review", modelId: "gemini-4-hydrogen", outputSchema: { type: "object" } });
    expect(result).toMatchObject({
      ok: true,
      structuredOutput: {
        title: "Return the sum of two inputs from add() (#1)",
        body: expect.stringMatching(/^## Why/) as string,
      },
    });
  });

  it("rejects a swapped model even though init repeats the requested one", () => {
    const lines = antigravityTranscript("swapped-model");
    expect(lines[0]).toContain('"model":"gemini-4-hydrogen"');
    expect(parse("swapped-model", 0, { modelId: "gemini-4-hydrogen" })).toMatchObject({
      ok: false,
      errorCode: "model-mismatch",
    });
  });

  it("refuses to confirm the model without a report for this conversation, and says why", () => {
    const report = (fields: Record<string, unknown>) => JSON.stringify({ event: "sandcastle.answering_model", ...fields });
    const withoutReport = antigravityTranscript("probe").filter((line) => !line.includes("sandcastle.answering_model"));
    const parseLines = (lines: readonly string[]) =>
      antigravityAdapter.parseOutput({ lines, exitCode: 0, timedOut: false }, baseInvocation());

    expect(parseLines(withoutReport)).toMatchObject({ ok: false, errorCode: "malformed-result" });
    expect(parseLines([...withoutReport, report({ conversation_id: "a-subagent", models: ["gemini-4-neon"] })])).toMatchObject({
      ok: false,
      errorCode: "malformed-result",
    });
    expect(parseLines([...withoutReport, report({ error: "Node.js is not installed" })])).toMatchObject({
      ok: false,
      errorCode: "malformed-result",
      detail: expect.stringContaining("Node.js is not installed") as string,
    });
  });

  it("classifies real failures, including the ones agy reports as SUCCESS with exit code 0", () => {
    expect(parse("bad-model", 1)).toMatchObject({ ok: false, errorCode: "model-unavailable" });
    expect(parse("bad-key", 3)).toMatchObject({ ok: false, errorCode: "missing-access" });
    expect(parse("print-timeout", 0)).toMatchObject({ ok: false, errorCode: "timeout" });
    expect(parse("denied-tool", 0)).toMatchObject({
      ok: false,
      errorCode: "provider-error",
      detail: "agy ended the turn without an answer after refusing a tool: Bash",
    });

    // Sandcastle sees stdout only, so the same timeout must be caught without the AGY_ERROR line.
    const stdoutOnly = antigravityTranscript("print-timeout").filter((line) => line.startsWith("{"));
    expect(
      antigravityAdapter.parseOutput({ lines: stdoutOnly, exitCode: 0, timedOut: false }, baseInvocation()),
    ).toMatchObject({ ok: false, errorCode: "timeout" });
  });

  it("does not mistake AGY_ERROR inside a tool result or answer for a failure", () => {
    const lines = antigravityTranscript("probe").map((line) => line.replaceAll('"ok\\n"', '"mentions AGY_ERROR: {}"'));
    expect(lines.join("\n")).toContain("AGY_ERROR");
    expect(
      antigravityAdapter.parseOutput({ lines, exitCode: 0, timedOut: false }, baseInvocation()),
    ).toMatchObject({ ok: true, output: "mentions AGY_ERROR: {}" });
  });

  it("streams the session ID and result, and turns false successes into errors", () => {
    const stream = (name: AntigravityTranscript) => antigravityTranscript(name).flatMap(parseAntigravityStreamLine);
    expect(stream("probe")).toEqual([
      { type: "session_id", sessionId: "00000000-0000-4000-8000-000000000001" },
      { type: "result", result: "ok\n" },
    ]);
    expect(stream("denied-tool").at(-1)).toMatchObject({ type: "error" });
    expect(stream("print-timeout").at(-1)).toMatchObject({ type: "error" });
  });
});
