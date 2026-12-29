/**
 * Hardened Claude Code harness adapter wrapping `@ai-hero/sandcastle`'s
 * `claudeCode()` provider.
 *
 * - Authenticates strictly via `ANTHROPIC_API_KEY` (`api-key`) or
 *   `CLAUDE_CODE_OAUTH_TOKEN` (`subscription`) with zero silent fallback.
 * - Enforces native `--max-turns` and `--max-budget-usd` caps.
 * - Probe and PR-writer roles disable built-in tools, MCP servers, and session
 *   persistence. With tools on, Claude Code tells the PR writer to add its own
 *   attribution footer. `--json-schema` still works because it adds its own tool.
 * - Review and PR-writer roles run in read-only `--permission-mode plan`.
 * - Enforces native `--json-schema` when an `outputSchema` is supplied.
 * - Parses `--output-format stream-json` for structured errors (even on exit 0),
 *   answering model identity (ignoring `<synthetic>`), token usage, and USD cost.
 */
import { claudeCode, type AgentProvider } from "@ai-hero/sandcastle";
import {
  buildLimitReport,
  classifyHarnessErrorText,
  parseJsonObjectLines,
  resolveStructuredOutput,
  validateHarnessInvocation,
  verifyAnsweringModel,
  type HarnessAdapter,
  type HarnessEvidence,
  type HarnessInvocation,
  type HarnessModelUsage,
  type HarnessRawExecution,
  type HarnessRunResult,
  type HarnessStreamEvent,
  type HarnessUsage,
  type PrepareCommandResult,
} from "../core/harness-runner.ts";
import { isRecord } from "../core/primitives.ts";

/** Extra Claude Code flags for probes and the PR writer: no built-in tools, no MCP servers, no disk session. */
export const CLAUDE_PROBE_ARGS = ["--tools", "", "--strict-mcp-config", "--no-session-persistence"] as const;

const SYNTHETIC_MODEL = "<synthetic>";

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const unique = (values: readonly string[]): string[] => [...new Set(values)];

const buildClaudeProvider = (invocation: HarnessInvocation): AgentProvider => {
  const extraArgs: string[] = [];
  if (invocation.mode === "probe" || invocation.mode === "pr-writer") {
    extraArgs.push(...CLAUDE_PROBE_ARGS);
  } else if (invocation.mode === "review") {
    extraArgs.push("--no-session-persistence");
  }
  if (invocation.outputSchema !== undefined) {
    extraArgs.push("--json-schema", JSON.stringify(invocation.outputSchema));
  }

  return claudeCode(invocation.modelId, {
    env: { ...invocation.env },
    captureSessions: false,
    maxTurns: invocation.limits.maxTurns,
    maxBudgetUsd: invocation.limits.maxBudgetUsd,
    ...(invocation.effort !== undefined ? { effort: invocation.effort } : {}),
    ...(invocation.mode === "review" || invocation.mode === "pr-writer" ? { permissionMode: "plan" as const } : {}),
    ...(extraArgs.length > 0 ? { extraArgs } : {}),
  });
};

const extractClaudeUsage = (
  events: readonly Record<string, unknown>[],
  resultEvent: Record<string, unknown> | undefined,
): HarnessUsage | undefined => {
  const totalCostUsd = asFiniteNumber(resultEvent?.total_cost_usd);

  if (resultEvent !== undefined && isRecord(resultEvent.modelUsage)) {
    const byModel: HarnessModelUsage[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadInputTokens = 0;
    let cacheCreationInputTokens = 0;
    let costSum = 0;
    let hasPerModelCost = false;

    for (const [modelId, rawModelUsage] of Object.entries(resultEvent.modelUsage)) {
      if (!isRecord(rawModelUsage)) continue;
      const input = asFiniteNumber(rawModelUsage.inputTokens) ?? asFiniteNumber(rawModelUsage.input_tokens) ?? 0;
      const output = asFiniteNumber(rawModelUsage.outputTokens) ?? asFiniteNumber(rawModelUsage.output_tokens) ?? 0;
      const cacheRead =
        asFiniteNumber(rawModelUsage.cacheReadInputTokens) ?? asFiniteNumber(rawModelUsage.cache_read_input_tokens) ?? 0;
      const cacheCreation =
        asFiniteNumber(rawModelUsage.cacheCreationInputTokens) ?? asFiniteNumber(rawModelUsage.cache_creation_input_tokens) ?? 0;
      const cost = asFiniteNumber(rawModelUsage.costUSD) ?? asFiniteNumber(rawModelUsage.cost_usd);
      if (cost !== undefined) {
        costSum += cost;
        hasPerModelCost = true;
      }

      inputTokens += input;
      outputTokens += output;
      cacheReadInputTokens += cacheRead;
      cacheCreationInputTokens += cacheCreation;

      byModel.push({
        modelId,
        inputTokens: input,
        outputTokens: output,
        cacheReadInputTokens: cacheRead,
        cacheCreationInputTokens: cacheCreation,
        totalTokens: input + output + cacheRead + cacheCreation,
        ...(cost !== undefined ? { reportedCostUsd: cost } : {}),
      });
    }

    if (byModel.length > 0) {
      const reportedCostUsd = totalCostUsd ?? (hasPerModelCost ? costSum : undefined);
      return {
        inputTokens,
        outputTokens,
        cacheReadInputTokens,
        cacheCreationInputTokens,
        totalTokens: inputTokens + outputTokens + cacheReadInputTokens + cacheCreationInputTokens,
        ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
        byModel,
      };
    }
  }

  if (resultEvent !== undefined && isRecord(resultEvent.usage)) {
    const u = resultEvent.usage;
    const input = asFiniteNumber(u.input_tokens) ?? asFiniteNumber(u.inputTokens);
    const output = asFiniteNumber(u.output_tokens) ?? asFiniteNumber(u.outputTokens);
    const cacheRead = asFiniteNumber(u.cache_read_input_tokens) ?? asFiniteNumber(u.cacheReadInputTokens) ?? 0;
    const cacheCreation = asFiniteNumber(u.cache_creation_input_tokens) ?? asFiniteNumber(u.cacheCreationInputTokens) ?? 0;
    if (input !== undefined || output !== undefined) {
      const safeInput = input ?? 0;
      const safeOutput = output ?? 0;
      return {
        inputTokens: safeInput,
        outputTokens: safeOutput,
        cacheReadInputTokens: cacheRead,
        cacheCreationInputTokens: cacheCreation,
        totalTokens: safeInput + safeOutput + cacheRead + cacheCreation,
        ...(totalCostUsd !== undefined ? { reportedCostUsd: totalCostUsd } : {}),
      };
    }
  }

  // Fallback: sum assistant turn usage when result has no aggregate usage.
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;
  let cacheCreationInputTokens = 0;
  let foundUsage = false;

  for (const event of events) {
    if (event.type !== "assistant" || !isRecord(event.message) || !isRecord(event.message.usage)) continue;
    const u = event.message.usage;
    const input = asFiniteNumber(u.input_tokens);
    const output = asFiniteNumber(u.output_tokens);
    if (input === undefined && output === undefined) continue;
    foundUsage = true;
    inputTokens += input ?? 0;
    outputTokens += output ?? 0;
    cacheReadInputTokens += asFiniteNumber(u.cache_read_input_tokens) ?? 0;
    cacheCreationInputTokens += asFiniteNumber(u.cache_creation_input_tokens) ?? 0;
  }

  if (!foundUsage && totalCostUsd === undefined) return undefined;
  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    totalTokens: inputTokens + outputTokens + cacheReadInputTokens + cacheCreationInputTokens,
    ...(totalCostUsd !== undefined ? { reportedCostUsd: totalCostUsd } : {}),
  };
};

const extractClaudeEvidence = (
  events: readonly Record<string, unknown>[],
  resultEvent: Record<string, unknown> | undefined,
): HarnessEvidence => {
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  const answeredBy = events.flatMap((e) => {
    const model = e.type === "assistant" && isRecord(e.message) ? asString(e.message.model) : undefined;
    return model !== undefined && model !== "" && model !== SYNTHETIC_MODEL ? [model] : [];
  });
  const usageFor =
    resultEvent !== undefined && isRecord(resultEvent.modelUsage) ? Object.keys(resultEvent.modelUsage) : [];
  const clientVersion = asString(init?.claude_code_version);
  const sessionId = asString(init?.session_id) ?? asString(resultEvent?.session_id);
  const turns = asFiniteNumber(resultEvent?.num_turns);

  return {
    ...(clientVersion !== undefined ? { clientVersion } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    answeredBy: unique(answeredBy),
    usageFor: unique(usageFor),
    ...(turns !== undefined ? { turns } : {}),
  };
};

const mapSandcastleStreamLine = (line: string): readonly HarnessStreamEvent[] => {
  const parsed = claudeCode("placeholder", { captureSessions: false }).parseStreamLine(line);
  const out: HarnessStreamEvent[] = [];
  for (const event of parsed) {
    if (event.type === "text") out.push({ type: "text", text: event.text });
    else if (event.type === "result") out.push({ type: "result", result: event.result });
    else if (event.type === "error") out.push({ type: "error", message: event.message });
    else if (event.type === "session_id") out.push({ type: "session_id", sessionId: event.sessionId });
    else if (event.type === "tool_call") out.push({ type: "tool_call", name: event.name, args: event.args });
  }
  return out;
};

export const claudeCodeAdapter: HarnessAdapter = {
  id: "claude-code",

  prepareCommand(invocation: HarnessInvocation): PrepareCommandResult {
    const invalid = validateHarnessInvocation("claude-code", invocation);
    if (invalid !== undefined) return invalid;

    const provider = buildClaudeProvider(invocation);
    const dangerouslySkipPermissions = invocation.mode !== "review" && invocation.mode !== "pr-writer";
    const built = provider.buildPrintCommand({
      prompt: invocation.prompt,
      dangerouslySkipPermissions,
    });

    return {
      ok: true,
      prepared: {
        harness: "claude-code",
        command: built.command,
        ...(built.stdin !== undefined ? { stdin: built.stdin } : {}),
        env: { ...invocation.env },
        captureSessions: false,
        limitReport: buildLimitReport("claude-code", invocation.limits, invocation.registry),
      },
    };
  },

  parseStreamLine(line: string): readonly HarnessStreamEvent[] {
    return mapSandcastleStreamLine(line);
  },

  parseOutput(raw: HarnessRawExecution, invocation: HarnessInvocation): HarnessRunResult {
    const limitReport = buildLimitReport("claude-code", invocation.limits, invocation.registry);
    const events = parseJsonObjectLines(raw.lines);
    const resultEvent = events.findLast((e) => e.type === "result");
    const evidence = extractClaudeEvidence(events, resultEvent);
    const usage = extractClaudeUsage(events, resultEvent);
    const durationPart = raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {};
    const usagePart = usage !== undefined ? { usage } : {};

    if (raw.timedOut) {
      return {
        ok: false,
        harness: "claude-code",
        errorCode: "timeout",
        detail: raw.error ?? `claude-code exceeded wall-clock timeout of ${invocation.limits.timeoutMs}ms`,
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    if (resultEvent !== undefined) {
      const subtype = asString(resultEvent.subtype);
      if (resultEvent.is_error === true || subtype !== "success") {
        const text = asString(resultEvent.result) ?? subtype ?? "claude-code returned an error result";
        const apiErrorType = asString(resultEvent.api_error_type) ?? asString(resultEvent.api_error) ?? subtype;
        const detail =
          asString(resultEvent.api_error_type) !== undefined ? `${text} (${String(resultEvent.api_error_type)})` : text;
        return {
          ok: false,
          harness: "claude-code",
          errorCode: classifyHarnessErrorText(text, apiErrorType),
          detail,
          evidence,
          ...usagePart,
          limitReport,
          ...durationPart,
        };
      }

      const rawText = asString(resultEvent.result);
      const nativeStructured = resultEvent.structured_output;
      if (rawText === undefined && nativeStructured === undefined) {
        return {
          ok: false,
          harness: "claude-code",
          errorCode: "malformed-result",
          detail: "claude-code result event contained neither text nor structured_output",
          evidence,
          ...usagePart,
          limitReport,
          ...durationPart,
        };
      }

      if (raw.exitCode !== undefined && raw.exitCode !== 0) {
        return {
          ok: false,
          harness: "claude-code",
          errorCode: "provider-error",
          detail: `claude-code returned a result but exited with code ${raw.exitCode}`,
          evidence,
          ...usagePart,
          limitReport,
          ...durationPart,
        };
      }

      if (invocation.verifyAnsweringModel !== false) {
        const modelCheck = verifyAnsweringModel(
          invocation.modelId,
          evidence,
          invocation.effort !== undefined ? { expectedEffort: invocation.effort } : undefined,
        );
        if (!modelCheck.ok) {
          return {
            ok: false,
            harness: "claude-code",
            errorCode: modelCheck.errorCode,
            detail: modelCheck.detail,
            evidence,
            ...usagePart,
            limitReport,
            ...durationPart,
          };
        }
      }

      const outputText = rawText ?? JSON.stringify(nativeStructured);
      const structured = resolveStructuredOutput(outputText, nativeStructured, invocation.outputSchema !== undefined);
      if (!structured.ok) {
        return {
          ok: false,
          harness: "claude-code",
          errorCode: "malformed-result",
          detail: structured.detail,
          evidence,
          ...usagePart,
          limitReport,
          ...durationPart,
        };
      }

      return {
        ok: true,
        harness: "claude-code",
        output: outputText,
        ...(structured.structuredOutput !== undefined ? { structuredOutput: structured.structuredOutput } : {}),
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    const fallbackText = [raw.error, raw.stderr].filter((s): s is string => s !== undefined && s.trim() !== "").join(" ");
    if (fallbackText !== "") {
      return {
        ok: false,
        harness: "claude-code",
        errorCode: classifyHarnessErrorText(fallbackText),
        detail: fallbackText,
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    if (raw.exitCode !== undefined && raw.exitCode !== 0) {
      return {
        ok: false,
        harness: "claude-code",
        errorCode: "provider-error",
        detail: `claude-code exited with code ${raw.exitCode} and produced no result`,
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    return {
      ok: false,
      harness: "claude-code",
      errorCode: "malformed-result",
      detail: "no claude-code result event could be parsed from output",
      evidence,
      ...usagePart,
      limitReport,
      ...durationPart,
    };
  },
};
