/**
 * Hardened Codex harness adapter wrapping `@ai-hero/sandcastle`'s `codex()`
 * provider for unattended work and enforcing read-only non-interactive
 * execution for review/probe/pr-writer roles.
 *
 * - Authenticates strictly via `CODEX_API_KEY` (`api-key`) or
 *   `CODEX_ACCESS_TOKEN` (`subscription`) with zero silent fallback.
 * - Executes non-interactively via stdin (`codex exec --json ...`).
 * - Enforces native `--output-schema <FILE>` when `outputSchema` is supplied
 *   (either directly via `outputSchemaPath` or by staging a temporary schema
 *   file cleaned up on exit).
 * - Extracts answering model, normalised uncached/cached/reasoning token usage,
 *   optional reported USD cost, and classifies `turn.failed`/`error` events
 *   consistently even when exit code is 0.
 */
import { codex } from "@ai-hero/sandcastle";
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
  type HarnessRawExecution,
  type HarnessRunResult,
  type HarnessStreamEvent,
  type HarnessUsage,
  type PrepareCommandResult,
} from "../core/harness-runner.ts";
import { isRecord } from "../core/primitives.ts";
import { shellQuote } from "./shell-quote.ts";

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const unique = (values: readonly string[]): string[] => [...new Set(values)];

const isReadOnlyMode = (mode: HarnessInvocation["mode"]): boolean =>
  mode === "review" || mode === "probe" || mode === "pr-writer";

const buildCodexCommand = (invocation: HarnessInvocation): { readonly command: string; readonly stdin: string } => {
  const extraArgs: string[] = ["--ephemeral"];
  if (invocation.outputSchemaPath !== undefined) {
    extraArgs.push("--output-schema", invocation.outputSchemaPath);
  }

  let execCommand: string;
  if (isReadOnlyMode(invocation.mode)) {
    const parts = [
      "codex",
      "exec",
      "--json",
      "-s",
      "read-only",
      "-c",
      shellQuote('approval_policy="never"'),
      "-m",
      shellQuote(invocation.modelId),
      ...(invocation.effort !== undefined ? ["-c", shellQuote(`model_reasoning_effort="${invocation.effort}"`)] : []),
      "--ephemeral",
      ...(invocation.outputSchemaPath !== undefined ? ["--output-schema", shellQuote(invocation.outputSchemaPath)] : []),
    ];
    execCommand = parts.join(" ");
  } else {
    const provider = codex(invocation.modelId, {
      env: { ...invocation.env },
      captureSessions: false,
      ...(invocation.effort !== undefined ? { effort: invocation.effort } : {}),
      extraArgs,
    });
    execCommand = provider.buildPrintCommand({
      prompt: invocation.prompt,
      dangerouslySkipPermissions: true,
    }).command;
  }

  if (invocation.outputSchema !== undefined && invocation.outputSchemaPath === undefined) {
    const schemaJson = JSON.stringify(invocation.outputSchema);
    const wrapped = [
      "set -eu",
      "schema_file=$(mktemp)",
      `trap 'rm -f "$schema_file"' EXIT`,
      `printf '%s\\n' ${shellQuote(schemaJson)} > "$schema_file"`,
      `${execCommand} --output-schema "$schema_file"`,
    ].join("\n");
    return { command: wrapped, stdin: invocation.prompt };
  }

  return { command: execCommand, stdin: invocation.prompt };
};

const extractCodexErrorDetails = (event: Record<string, unknown>): { readonly message: string; readonly code?: string } => {
  if (event.type === "error") {
    const message = asString(event.message) ?? (isRecord(event.error) ? asString(event.error.message) : undefined) ?? "codex error";
    const code = asString(event.code) ?? (isRecord(event.error) ? asString(event.error.code) ?? asString(event.error.type) : undefined);
    return { message, ...(code !== undefined ? { code } : {}) };
  }
  const err = event.error;
  if (typeof err === "string") return { message: err };
  if (isRecord(err)) {
    const message = asString(err.message) ?? asString(err.type) ?? JSON.stringify(err);
    const code = asString(err.code) ?? asString(err.type);
    return { message, ...(code !== undefined ? { code } : {}) };
  }
  return { message: "codex turn failed" };
};

const extractCodexUsage = (events: readonly Record<string, unknown>[]): HarnessUsage | undefined => {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;
  let reasoningTokens = 0;
  let hasReasoning = false;
  let costSum = 0;
  let hasCost = false;
  let foundUsage = false;

  for (const event of events) {
    if (event.type !== "turn.completed" && event.type !== "response.completed") continue;
    const usageSource = isRecord(event.usage)
      ? event.usage
      : isRecord(event.response) && isRecord(event.response.usage)
        ? event.response.usage
        : undefined;

    if (usageSource !== undefined) {
      const rawInput = asFiniteNumber(usageSource.input_tokens);
      const rawOutput = asFiniteNumber(usageSource.output_tokens);
      if (rawInput !== undefined || rawOutput !== undefined) {
        foundUsage = true;
        const cached =
          asFiniteNumber(usageSource.cached_input_tokens) ??
          (isRecord(usageSource.input_tokens_details) ? asFiniteNumber(usageSource.input_tokens_details.cached_tokens) : undefined) ??
          0;
        const uncached = Math.max(0, (rawInput ?? 0) - cached);
        inputTokens += uncached;
        cacheReadInputTokens += cached;
        outputTokens += rawOutput ?? 0;

        const reasoning =
          asFiniteNumber(usageSource.reasoning_output_tokens) ??
          asFiniteNumber(usageSource.reasoning_tokens) ??
          (isRecord(usageSource.output_tokens_details) ? asFiniteNumber(usageSource.output_tokens_details.reasoning_tokens) : undefined);
        if (reasoning !== undefined) {
          reasoningTokens += reasoning;
          hasReasoning = true;
        }
      }
      const usageCost = asFiniteNumber(usageSource.cost_usd) ?? asFiniteNumber(usageSource.total_cost_usd);
      if (usageCost !== undefined) {
        costSum += usageCost;
        hasCost = true;
      }
    }

    const eventCost = asFiniteNumber(event.total_cost_usd) ?? asFiniteNumber(event.cost_usd);
    if (eventCost !== undefined) {
      costSum += eventCost;
      hasCost = true;
    }
  }

  if (!foundUsage && !hasCost) return undefined;
  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens: 0,
    ...(hasReasoning ? { reasoningTokens } : {}),
    totalTokens: inputTokens + cacheReadInputTokens + outputTokens,
    ...(hasCost ? { reportedCostUsd: costSum } : {}),
  };
};

const extractCodexEvidence = (events: readonly Record<string, unknown>[]): HarnessEvidence => {
  const threadStart = events.find((e) => e.type === "thread.started");
  const sessionId = asString(threadStart?.thread_id);
  const clientVersion = asString(threadStart?.cli_version) ?? asString(threadStart?.codex_version);

  const answeredBy: string[] = [];
  const usageFor: string[] = [];
  let turns = 0;

  for (const event of events) {
    if (event.type === "item.completed" && isRecord(event.item) && event.item.type === "agent_message") {
      const model = asString(event.item.model) ?? asString(event.model);
      if (model !== undefined && model !== "") answeredBy.push(model);
    } else if (event.type === "turn.completed") {
      turns += 1;
      const model = asString(event.model) ?? (isRecord(event.response) ? asString(event.response.model) : undefined);
      if (model !== undefined && model !== "") {
        answeredBy.push(model);
        usageFor.push(model);
      }
      const usageMap = isRecord(event.modelUsage) ? event.modelUsage : isRecord(event.model_usage) ? event.model_usage : undefined;
      if (usageMap !== undefined) {
        for (const key of Object.keys(usageMap)) usageFor.push(key);
      }
    } else if (event.type === "response.completed" && isRecord(event.response)) {
      const model = asString(event.response.model);
      if (model !== undefined && model !== "") {
        answeredBy.push(model);
        usageFor.push(model);
      }
    }
  }

  return {
    ...(clientVersion !== undefined ? { clientVersion } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    answeredBy: unique(answeredBy),
    usageFor: unique(usageFor),
    ...(turns > 0 ? { turns } : {}),
  };
};

const mapCodexStreamLine = (line: string): readonly HarnessStreamEvent[] => {
  const parsed = codex("placeholder", { captureSessions: false }).parseStreamLine(line);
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

export const codexAdapter: HarnessAdapter = {
  id: "codex",

  prepareCommand(invocation: HarnessInvocation): PrepareCommandResult {
    const invalid = validateHarnessInvocation("codex", invocation);
    if (invalid !== undefined) return invalid;

    const { command, stdin } = buildCodexCommand(invocation);
    return {
      ok: true,
      prepared: {
        harness: "codex",
        command,
        stdin,
        env: { ...invocation.env },
        captureSessions: false,
        limitReport: buildLimitReport("codex", invocation.limits, invocation.registry),
      },
    };
  },

  parseStreamLine(line: string): readonly HarnessStreamEvent[] {
    return mapCodexStreamLine(line);
  },

  parseOutput(raw: HarnessRawExecution, invocation: HarnessInvocation): HarnessRunResult {
    const limitReport = buildLimitReport("codex", invocation.limits, invocation.registry);
    const events = parseJsonObjectLines(raw.lines);
    const evidence = extractCodexEvidence(events);
    const usage = extractCodexUsage(events);
    const durationPart = raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {};
    const usagePart = usage !== undefined ? { usage } : {};

    if (raw.timedOut) {
      return {
        ok: false,
        harness: "codex",
        errorCode: "timeout",
        detail: raw.error ?? `codex exceeded wall-clock timeout of ${invocation.limits.timeoutMs}ms`,
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    const failure = events.find((e) => e.type === "turn.failed" || e.type === "error");
    if (failure !== undefined) {
      const { message, code } = extractCodexErrorDetails(failure);
      return {
        ok: false,
        harness: "codex",
        errorCode: classifyHarnessErrorText(message, code),
        detail: message,
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    const completed = events.some((e) => e.type === "turn.completed");
    const lastMessage = events.findLast(
      (e) => e.type === "item.completed" && isRecord(e.item) && e.item.type === "agent_message",
    );
    const text = lastMessage !== undefined && isRecord(lastMessage.item) ? asString(lastMessage.item.text) : undefined;

    if (completed && text !== undefined) {
      if (raw.exitCode !== undefined && raw.exitCode !== 0) {
        return {
          ok: false,
          harness: "codex",
          errorCode: "provider-error",
          detail: `codex reported an answer but exited with code ${raw.exitCode}`,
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
            harness: "codex",
            errorCode: modelCheck.errorCode,
            detail: modelCheck.detail,
            evidence,
            ...usagePart,
            limitReport,
            ...durationPart,
          };
        }
      }

      const structured = resolveStructuredOutput(text, undefined, invocation.outputSchema !== undefined);
      if (!structured.ok) {
        return {
          ok: false,
          harness: "codex",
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
        harness: "codex",
        output: text,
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
        harness: "codex",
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
        harness: "codex",
        errorCode: "provider-error",
        detail: `codex exited with code ${raw.exitCode} and produced no completed turn`,
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    return {
      ok: false,
      harness: "codex",
      errorCode: "malformed-result",
      detail: "no completed codex agent_message could be parsed from output",
      evidence,
      ...usagePart,
      limitReport,
      ...durationPart,
    };
  },
};
