/**
 * Hardened Antigravity (`agy`) headless harness adapter.
 *
 * - Authenticates strictly via `GEMINI_API_KEY` (`api-key`); subscription mode
 *   is explicitly refused until an unattended authentication path is verified.
 * - Passes inline session provider settings (`--settings '{"modelProvider":"gemini"}'`)
 *   instead of scripting temporary home settings files.
 * - Uses explicit unattended auto flags (`--mode auto --dangerously-skip-permissions`)
 *   for `implement`/`fix`, read-only plan mode (`--mode plan`) for `review` and
 *   `pr-writer`, and disabled slash commands (`--mode plan --disable-slash-commands`)
 *   for `probe`.
 * - Enforces native `--json-schema` for structured outputs (e.g., review verdicts).
 * - Delivers prompts via NDJSON `stream-json` user events on stdin.
 * - Normalises effort-suffixed answering models (`-high`, `:high`, `(high)`,
 *   `models/...`) and extracts normalised token usage and reported USD cost.
 */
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
import { shellQuote } from "./shell-quote.ts";

/** Inline session settings selecting the Gemini API-key model provider for the current run only. */
export const ANTIGRAVITY_INLINE_SETTINGS = '{"modelProvider":"gemini"}' as const;

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const unique = (values: readonly string[]): string[] => [...new Set(values)];

/** Encodes a prompt as a single Antigravity `stream-json` user event on stdin. */
export const antigravityStdin = (prompt: string): string =>
  `${JSON.stringify({ type: "user", message: { role: "user", content: prompt } })}\n`;

/** Builds the headless `agy` CLI command for an invocation. */
export const buildAntigravityCommand = (invocation: HarnessInvocation): string => {
  const timeoutSeconds = Math.max(1, Math.ceil(invocation.limits.timeoutMs / 1_000));
  const args: string[] = [
    "agy",
    // No `-p`: since agy 1.6 it takes the next argument as the prompt. Stdin
    // `--input-format stream-json` is already a headless (print-mode) session.
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--settings",
    shellQuote(ANTIGRAVITY_INLINE_SETTINGS),
    "--model",
    shellQuote(invocation.modelId),
    ...(invocation.effort !== undefined ? ["--effort", invocation.effort] : []),
    "--print-timeout",
    `${timeoutSeconds}s`,
  ];

  if (invocation.mode === "implement" || invocation.mode === "fix") {
    args.push("--mode", "auto", "--dangerously-skip-permissions");
  } else if (invocation.mode === "probe") {
    args.push("--mode", "plan", "--disable-slash-commands");
  } else {
    args.push("--mode", "plan");
  }

  if (invocation.outputSchema !== undefined) {
    args.push("--json-schema", shellQuote(JSON.stringify(invocation.outputSchema)));
  }

  return args.join(" ");
};

const parseAgyErrorLine = (line: string): { readonly message: string; readonly code?: string } => {
  const trimmed = line.trim();
  const jsonStart = trimmed.indexOf("{");
  if (jsonStart !== -1) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(jsonStart));
      if (isRecord(parsed)) {
        const message = asString(parsed.message) ?? trimmed;
        const code = asString(parsed.code) ?? asString(parsed.type);
        return { message, ...(code !== undefined ? { code } : {}) };
      }
    } catch {
      // Fall back to the full line text.
    }
  }
  return { message: trimmed };
};

const extractTokenBlock = (
  source: Record<string, unknown>,
): {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly cacheCreationInputTokens: number;
  readonly reasoningTokens?: number;
} | undefined => {
  const input =
    asFiniteNumber(source.input) ??
    asFiniteNumber(source.input_tokens) ??
    asFiniteNumber(source.inputTokens) ??
    asFiniteNumber(source.prompt) ??
    asFiniteNumber(source.prompt_token_count);
  const output =
    asFiniteNumber(source.output) ??
    asFiniteNumber(source.output_tokens) ??
    asFiniteNumber(source.outputTokens) ??
    asFiniteNumber(source.candidates) ??
    asFiniteNumber(source.candidates_token_count);
  const cacheRead =
    asFiniteNumber(source.cached) ??
    asFiniteNumber(source.cached_input_tokens) ??
    asFiniteNumber(source.cache_read_input_tokens) ??
    asFiniteNumber(source.cacheReadInputTokens) ??
    asFiniteNumber(source.cached_content_token_count) ??
    0;
  const cacheCreation =
    asFiniteNumber(source.cache_creation_input_tokens) ?? asFiniteNumber(source.cacheCreationInputTokens) ?? 0;
  const reasoning =
    asFiniteNumber(source.thoughts) ??
    asFiniteNumber(source.thoughts_token_count) ??
    asFiniteNumber(source.reasoning_tokens) ??
    asFiniteNumber(source.reasoningTokens);

  if (input === undefined && output === undefined && cacheRead === 0 && reasoning === undefined) {
    return undefined;
  }

  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheCreation,
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  };
};

const extractAntigravityUsage = (resultEvent: Record<string, unknown> | undefined): HarnessUsage | undefined => {
  if (resultEvent === undefined) return undefined;

  const stats = isRecord(resultEvent.stats) ? resultEvent.stats : undefined;
  const topCost =
    asFiniteNumber(resultEvent.total_cost_usd) ??
    asFiniteNumber(resultEvent.cost_usd) ??
    asFiniteNumber(stats?.total_cost_usd) ??
    asFiniteNumber(stats?.cost_usd);

  if (stats !== undefined && isRecord(stats.models)) {
    const byModel: HarnessModelUsage[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadInputTokens = 0;
    let cacheCreationInputTokens = 0;
    let reasoningTokens = 0;
    let hasReasoning = false;
    let costSum = 0;
    let hasCost = false;

    for (const [modelId, rawModel] of Object.entries(stats.models)) {
      if (!isRecord(rawModel)) continue;
      const tokenSource = isRecord(rawModel.tokens) ? rawModel.tokens : rawModel;
      const tokens = extractTokenBlock(tokenSource);
      const cost = asFiniteNumber(rawModel.cost_usd) ?? asFiniteNumber(rawModel.costUSD);
      if (cost !== undefined) {
        costSum += cost;
        hasCost = true;
      }
      if (tokens === undefined) continue;

      inputTokens += tokens.inputTokens;
      outputTokens += tokens.outputTokens;
      cacheReadInputTokens += tokens.cacheReadInputTokens;
      cacheCreationInputTokens += tokens.cacheCreationInputTokens;
      if (tokens.reasoningTokens !== undefined) {
        reasoningTokens += tokens.reasoningTokens;
        hasReasoning = true;
      }

      const modelTotal =
        tokens.inputTokens +
        tokens.outputTokens +
        tokens.cacheReadInputTokens +
        tokens.cacheCreationInputTokens +
        (tokens.reasoningTokens ?? 0);

      byModel.push({
        modelId,
        inputTokens: tokens.inputTokens,
        outputTokens: tokens.outputTokens,
        cacheReadInputTokens: tokens.cacheReadInputTokens,
        cacheCreationInputTokens: tokens.cacheCreationInputTokens,
        ...(tokens.reasoningTokens !== undefined ? { reasoningTokens: tokens.reasoningTokens } : {}),
        totalTokens: modelTotal,
        ...(cost !== undefined ? { reportedCostUsd: cost } : {}),
      });
    }

    if (byModel.length > 0) {
      const reportedCostUsd = topCost ?? (hasCost ? costSum : undefined);
      return {
        inputTokens,
        outputTokens,
        cacheReadInputTokens,
        cacheCreationInputTokens,
        ...(hasReasoning ? { reasoningTokens } : {}),
        totalTokens:
          inputTokens + outputTokens + cacheReadInputTokens + cacheCreationInputTokens + (hasReasoning ? reasoningTokens : 0),
        ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
        byModel,
      };
    }
  }

  const usageSource = isRecord(resultEvent.usage) ? resultEvent.usage : stats;
  if (usageSource !== undefined) {
    const tokens = extractTokenBlock(usageSource);
    const usageCost =
      topCost ?? asFiniteNumber(usageSource.total_cost_usd) ?? asFiniteNumber(usageSource.cost_usd) ?? asFiniteNumber(usageSource.costUSD);
    if (tokens !== undefined) {
      return {
        ...tokens,
        totalTokens:
          tokens.inputTokens +
          tokens.outputTokens +
          tokens.cacheReadInputTokens +
          tokens.cacheCreationInputTokens +
          (tokens.reasoningTokens ?? 0),
        ...(usageCost !== undefined ? { reportedCostUsd: usageCost } : {}),
      };
    }
    if (usageCost !== undefined) {
      return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        totalTokens: 0,
        reportedCostUsd: usageCost,
      };
    }
  }

  return undefined;
};

const extractAntigravityEvidence = (
  events: readonly Record<string, unknown>[],
  resultEvent: Record<string, unknown> | undefined,
): HarnessEvidence => {
  const init = events.find((e) => e.type === "init");
  const clientVersion =
    asString(init?.cli_version) ?? asString(init?.version) ?? asString(resultEvent?.cli_version);
  const sessionId = asString(init?.session_id) ?? asString(resultEvent?.session_id);

  const answeredBy: string[] = [];
  for (const event of events) {
    if (event.type === "assistant" || (event.type === "message" && event.role === "assistant")) {
      const model =
        asString(event.model) ?? (isRecord(event.message) ? asString(event.message.model) : undefined);
      if (model !== undefined && model !== "") answeredBy.push(model);
    }
  }

  const resultModel = asString(resultEvent?.model);
  if (resultModel !== undefined && resultModel !== "") {
    answeredBy.push(resultModel);
  }

  const usageFor: string[] = [];
  if (resultEvent !== undefined && isRecord(resultEvent.stats) && isRecord(resultEvent.stats.models)) {
    for (const modelId of Object.keys(resultEvent.stats.models)) {
      usageFor.push(modelId);
    }
  }
  if (resultModel !== undefined && resultModel !== "" && !usageFor.includes(resultModel)) {
    usageFor.push(resultModel);
  }

  const turns = asFiniteNumber(resultEvent?.num_turns) ?? asFiniteNumber(resultEvent?.turns);

  return {
    ...(clientVersion !== undefined ? { clientVersion } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    answeredBy: unique(answeredBy),
    usageFor: unique(usageFor),
    ...(turns !== undefined ? { turns } : {}),
  };
};

export const parseAntigravityStreamLine = (line: string): readonly HarnessStreamEvent[] => {
  const trimmed = line.trim();
  if (trimmed === "") return [];
  if (trimmed.includes("AGY_ERROR")) {
    return [{ type: "error", message: parseAgyErrorLine(trimmed).message }];
  }
  if (!trimmed.startsWith("{")) return [];
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!isRecord(value)) return [];
  if (value.type === "init" && typeof value.session_id === "string") {
    return [{ type: "session_id", sessionId: value.session_id }];
  }
  if (value.type === "error") {
    const errObj = isRecord(value.error) ? value.error : value;
    const message = asString(errObj.message) ?? "antigravity error";
    return [{ type: "error", message }];
  }
  if (value.type !== "result") return [];
  if (value.status === "success" && typeof value.response === "string") {
    return [{ type: "result", result: value.response }];
  }
  const errObj = isRecord(value.error) ? value.error : undefined;
  return [{ type: "error", message: asString(errObj?.message) ?? `status ${String(value.status)}` }];
};

export const antigravityAdapter: HarnessAdapter = {
  id: "antigravity",

  prepareCommand(invocation: HarnessInvocation): PrepareCommandResult {
    const invalid = validateHarnessInvocation("antigravity", invocation);
    if (invalid !== undefined) return invalid;

    return {
      ok: true,
      prepared: {
        harness: "antigravity",
        command: buildAntigravityCommand(invocation),
        stdin: antigravityStdin(invocation.prompt),
        env: { ...invocation.env },
        captureSessions: false,
        limitReport: buildLimitReport("antigravity", invocation.limits, invocation.registry),
      },
    };
  },

  parseStreamLine(line: string): readonly HarnessStreamEvent[] {
    return parseAntigravityStreamLine(line);
  },

  parseOutput(raw: HarnessRawExecution, invocation: HarnessInvocation): HarnessRunResult {
    const limitReport = buildLimitReport("antigravity", invocation.limits, invocation.registry);
    const events = parseJsonObjectLines(raw.lines);
    const resultEvent = events.findLast((e) => e.type === "result");
    const evidence = extractAntigravityEvidence(events, resultEvent);
    const usage = extractAntigravityUsage(resultEvent);
    const durationPart = raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {};
    const usagePart = usage !== undefined ? { usage } : {};

    if (raw.timedOut) {
      return {
        ok: false,
        harness: "antigravity",
        errorCode: "timeout",
        detail: raw.error ?? `antigravity exceeded wall-clock timeout of ${invocation.limits.timeoutMs}ms`,
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    const agyErrorLine = raw.lines.find((line) => line.includes("AGY_ERROR"));
    if (agyErrorLine !== undefined) {
      const { message, code } = parseAgyErrorLine(agyErrorLine);
      return {
        ok: false,
        harness: "antigravity",
        errorCode: classifyHarnessErrorText(message, code),
        detail: message,
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    const errorEvent = events.find((e) => e.type === "error");
    if (errorEvent !== undefined) {
      const errObj = isRecord(errorEvent.error) ? errorEvent.error : errorEvent;
      const message = asString(errObj.message) ?? "antigravity error";
      const code = asString(errObj.code) ?? asString(errObj.type);
      return {
        ok: false,
        harness: "antigravity",
        errorCode: classifyHarnessErrorText(message, code),
        detail: message,
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    if (resultEvent !== undefined) {
      if (resultEvent.status !== "success") {
        const errObj = isRecord(resultEvent.error) ? resultEvent.error : undefined;
        const message = asString(errObj?.message) ?? asString(resultEvent.error) ?? `status ${String(resultEvent.status)}`;
        const code = asString(errObj?.code) ?? asString(errObj?.type);
        return {
          ok: false,
          harness: "antigravity",
          errorCode: classifyHarnessErrorText(message, code),
          detail: message,
          evidence,
          ...usagePart,
          limitReport,
          ...durationPart,
        };
      }

      const rawText = asString(resultEvent.response);
      const nativeStructured = resultEvent.structured_output;
      if (rawText === undefined && nativeStructured === undefined) {
        return {
          ok: false,
          harness: "antigravity",
          errorCode: "malformed-result",
          detail: "antigravity result event contained neither response text nor structured_output",
          evidence,
          ...usagePart,
          limitReport,
          ...durationPart,
        };
      }

      if (raw.exitCode !== undefined && raw.exitCode !== 0) {
        return {
          ok: false,
          harness: "antigravity",
          errorCode: "provider-error",
          detail: `antigravity reported a result but exited with code ${raw.exitCode}`,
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
            harness: "antigravity",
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
          harness: "antigravity",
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
        harness: "antigravity",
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
        harness: "antigravity",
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
        harness: "antigravity",
        errorCode: "provider-error",
        detail: `antigravity exited with code ${raw.exitCode} and produced no result`,
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    return {
      ok: false,
      harness: "antigravity",
      errorCode: "malformed-result",
      detail: "no antigravity result event could be parsed from output",
      evidence,
      ...usagePart,
      limitReport,
      ...durationPart,
    };
  },
};
