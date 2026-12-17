/**
 * Hardened OpenCode (OpenRouter) headless harness adapter.
 *
 * - Authenticates strictly via `OPENROUTER_API_KEY` (`api-key`); subscription
 *   mode and ambiguous or leaked credentials are refused with zero execution.
 * - Generates per-run `OPENCODE_CONFIG_CONTENT` JSON declaring resolved
 *   OpenRouter models (unprefixed keys under `provider.openrouter.models`)
 *   without mutating host user configuration, and sets
 *   `OPENCODE_DISABLE_AUTOUPDATE=1`.
 * - Enforces non-interactive allow permissions (`permission: { "*": "allow" }`)
 *   and `--agent build` for `implement`/`fix`, read-only permissions and
 *   `--agent plan` for `review`/`pr-writer`, and deny-all tool permissions
 *   with `--agent plan` for `probe`.
 * - Normalises `openrouter/` prefixes in opposite directions (prefixed for
 *   CLI `--model`, unprefixed for `provider.openrouter.models`, and normalised
 *   during answering-model verification).
 * - Maps reasoning `effort` cleanly to OpenCode's `--variant` flag.
 * - Delivers prompts via stdin (`opencode run --format json ...`) so large
 *   prompts never hit `ARG_MAX` or appear in argv.
 * - Parses OpenCode JSONL stream output (`step_start`, `text`, `tool_use`,
 *   `step_finish`, `error`) for normalised token usage, reported USD cost,
 *   answering-model identity, and structured error classification.
 */
import {
  buildLimitReport,
  classifyHarnessErrorText,
  parseJsonObjectLines,
  resolveStructuredOutput,
  validateHarnessInvocation,
  verifyAnsweringModel,
  type HarnessAdapter,
  type HarnessErrorCode,
  type HarnessEvidence,
  type HarnessInvocation,
  type HarnessInvocationMode,
  type HarnessModelUsage,
  type HarnessRawExecution,
  type HarnessRunResult,
  type HarnessStreamEvent,
  type HarnessUsage,
  type PrepareCommandResult,
} from "../core/harness-runner.ts";
import { isRecord } from "../core/primitives.ts";
import { shellQuote } from "./shell-quote.ts";

/** Canonical OpenRouter routing prefix expected by OpenCode's CLI `--model` flag. */
export const OPENROUTER_PREFIX = "openrouter/" as const;

/** Environment variable used by OpenCode to inject per-run JSON config without mutating host files. */
export const OPENCODE_CONFIG_CONTENT_ENV = "OPENCODE_CONFIG_CONTENT" as const;

/** Environment variable disabling OpenCode CLI auto-update checks during unattended runs. */
export const OPENCODE_DISABLE_AUTOUPDATE_ENV = "OPENCODE_DISABLE_AUTOUPDATE" as const;

export type OpenCodePermissionAction = "allow" | "deny" | "ask";

export interface OpenCodePermissionConfig {
  readonly "*": OpenCodePermissionAction;
  readonly read?: OpenCodePermissionAction;
  readonly glob?: OpenCodePermissionAction;
  readonly grep?: OpenCodePermissionAction;
  readonly list?: OpenCodePermissionAction;
  readonly lsp?: OpenCodePermissionAction;
  readonly edit?: OpenCodePermissionAction;
  readonly write?: OpenCodePermissionAction;
  readonly bash?: OpenCodePermissionAction;
  readonly task?: OpenCodePermissionAction;
  readonly external_directory?: OpenCodePermissionAction;
  readonly todowrite?: OpenCodePermissionAction;
  readonly question?: OpenCodePermissionAction;
  readonly webfetch?: OpenCodePermissionAction;
  readonly websearch?: OpenCodePermissionAction;
}

export interface OpenCodeRuntimeConfig {
  readonly autoupdate: false;
  readonly permission: OpenCodePermissionConfig;
  readonly provider: {
    readonly openrouter: {
      readonly models: Readonly<Record<string, Readonly<Record<string, never>>>>;
    };
  };
}

const READ_ONLY_PERMISSIONS: OpenCodePermissionConfig = {
  "*": "deny",
  read: "allow",
  glob: "allow",
  grep: "allow",
  list: "allow",
  lsp: "allow",
  edit: "deny",
  write: "deny",
  bash: "deny",
  task: "deny",
  external_directory: "deny",
  todowrite: "deny",
  question: "deny",
  webfetch: "deny",
  websearch: "deny",
};

const WORK_PERMISSIONS: OpenCodePermissionConfig = {
  "*": "allow",
};

const PROBE_PERMISSIONS: OpenCodePermissionConfig = {
  "*": "deny",
};

const OPENCODE_TOOL_ARG_FIELDS: Readonly<Record<string, string>> = {
  bash: "command",
  webfetch: "url",
  task: "description",
};

const OPENROUTER_UNAVAILABLE_PATTERN =
  /no endpoints found|zero data retention|not a valid model|providermodelnotfound|modelnotfound/i;

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const unique = (values: readonly string[]): string[] => [...new Set(values)];
const sumUsd = (value: number): number => Number(value.toPrecision(12));

/** Strips a leading `openrouter/` prefix (case-insensitive) for `provider.openrouter.models` keys. */
export const stripOpenRouterPrefix = (modelId: string): string => {
  const trimmed = modelId.trim();
  if (trimmed.toLowerCase().startsWith(OPENROUTER_PREFIX)) {
    return trimmed.slice(OPENROUTER_PREFIX.length);
  }
  return trimmed;
};

/** Ensures a resolved OpenRouter model ID carries the `openrouter/` prefix required by OpenCode's CLI. */
export const normaliseOpenRouterModelId = (modelId: string): string => {
  const stripped = stripOpenRouterPrefix(modelId);
  return stripped === "" ? "" : `${OPENROUTER_PREFIX}${stripped}`;
};

const permissionsForMode = (mode: HarnessInvocationMode): OpenCodePermissionConfig => {
  if (mode === "implement" || mode === "fix") return WORK_PERMISSIONS;
  if (mode === "probe") return PROBE_PERMISSIONS;
  return READ_ONLY_PERMISSIONS;
};

/**
 * Builds the runtime `OPENCODE_CONFIG_CONTENT` JSON object declaring resolved
 * OpenRouter models (unprefixed keys) and mode-appropriate non-interactive
 * permissions without mutating host user configuration.
 */
export const buildOpenCodeRuntimeConfig = (
  models: readonly string[],
  mode: HarnessInvocationMode,
): OpenCodeRuntimeConfig => {
  const declared: Record<string, Readonly<Record<string, never>>> = {};
  for (const model of models) {
    const key = stripOpenRouterPrefix(model);
    if (key !== "") {
      declared[key] = {};
    }
  }
  return {
    autoupdate: false,
    permission: permissionsForMode(mode),
    provider: {
      openrouter: {
        models: declared,
      },
    },
  };
};

/** Builds the headless `opencode run` CLI command for an invocation (prompt delivered via stdin). */
export const buildOpenCodeCommand = (invocation: HarnessInvocation): string => {
  const cliModel = normaliseOpenRouterModelId(invocation.modelId);
  const agent = invocation.mode === "implement" || invocation.mode === "fix" ? "build" : "plan";
  const args: string[] = [
    "opencode",
    "run",
    "--format",
    "json",
    "--model",
    shellQuote(cliModel),
    ...(invocation.effort !== undefined ? ["--variant", invocation.effort] : []),
    "--agent",
    agent,
  ];
  return args.join(" ");
};

interface OpenCodeErrorDetails {
  readonly message: string;
  readonly name?: string;
  readonly code?: string;
  readonly statusCode?: number;
}

const parseNestedResponseBody = (rawBody: string | undefined): { readonly message?: string; readonly code?: string; readonly statusCode?: number } => {
  if (rawBody === undefined) return {};
  const trimmed = rawBody.trim();
  if (!trimmed.startsWith("{")) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isRecord(parsed)) return {};
    const errObj = isRecord(parsed.error) ? parsed.error : parsed;
    const message = asNonEmptyString(errObj.message);
    const rawCode = errObj.code;
    const code = typeof rawCode === "string" ? rawCode : typeof rawCode === "number" ? String(rawCode) : asNonEmptyString(errObj.type);
    const statusCode = asFiniteNumber(errObj.status) ?? asFiniteNumber(rawCode);
    return {
      ...(message !== undefined ? { message } : {}),
      ...(code !== undefined ? { code } : {}),
      ...(statusCode !== undefined ? { statusCode } : {}),
    };
  } catch {
    return {};
  }
};

const extractOpenCodeError = (event: Record<string, unknown>): OpenCodeErrorDetails => {
  const rawErr = event.error;
  if (typeof rawErr === "string" && rawErr.trim() !== "") {
    return { message: rawErr.trim() };
  }

  const errObj = isRecord(rawErr) ? rawErr : undefined;
  const dataObj = errObj !== undefined && isRecord(errObj.data) ? errObj.data : undefined;
  const bodyDetails = parseNestedResponseBody(asString(dataObj?.responseBody) ?? asString(errObj?.responseBody));

  const name = asNonEmptyString(errObj?.name);
  const primaryMessage =
    asNonEmptyString(dataObj?.message) ??
    asNonEmptyString(errObj?.message) ??
    asNonEmptyString(event.message);
  const bodyMessage = bodyDetails.message;

  let message: string;
  if (primaryMessage !== undefined && bodyMessage !== undefined && !primaryMessage.includes(bodyMessage)) {
    message = `${primaryMessage}: ${bodyMessage}`;
  } else {
    message = primaryMessage ?? bodyMessage ?? name ?? "opencode error";
  }

  const rawCode =
    asNonEmptyString(dataObj?.code) ??
    asNonEmptyString(dataObj?.type) ??
    asNonEmptyString(errObj?.code) ??
    asNonEmptyString(errObj?.type) ??
    asNonEmptyString(event.code) ??
    bodyDetails.code;

  const statusCode =
    asFiniteNumber(dataObj?.statusCode) ??
    asFiniteNumber(dataObj?.status) ??
    asFiniteNumber(errObj?.statusCode) ??
    asFiniteNumber(event.statusCode) ??
    bodyDetails.statusCode;

  return {
    message,
    ...(name !== undefined ? { name } : {}),
    ...(rawCode !== undefined ? { code: rawCode } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
};

const classifyOpenCodeError = (details: OpenCodeErrorDetails): Exclude<HarnessErrorCode, "model-mismatch"> => {
  const normalizedName = details.name?.toLowerCase();
  if (normalizedName === "providerautherror") return "missing-access";
  if (normalizedName === "modelnotfounderror" || normalizedName === "providermodelnotfounderror") {
    return "model-unavailable";
  }

  if (details.statusCode === 401 || details.statusCode === 403) return "missing-access";
  if (details.statusCode === 404) return "model-unavailable";
  if (details.statusCode === 408 || details.statusCode === 504) return "timeout";

  if (OPENROUTER_UNAVAILABLE_PATTERN.test(details.message)) return "model-unavailable";

  return classifyHarnessErrorText(details.message, details.code);
};

const combineProviderAndModel = (providerId: string | undefined, modelId: string | undefined): string | undefined => {
  if (modelId === undefined) return undefined;
  if (providerId === undefined) return modelId;
  const prefix = `${providerId.toLowerCase()}/`;
  return modelId.toLowerCase().startsWith(prefix) ? modelId : `${providerId}/${modelId}`;
};

const extractModelFromRecord = (record: Record<string, unknown>): string | undefined => {
  const direct = asNonEmptyString(record.model);
  if (direct !== undefined) return direct;

  const modelId = asNonEmptyString(record.modelID) ?? asNonEmptyString(record.model_id);
  const providerId = asNonEmptyString(record.providerID) ?? asNonEmptyString(record.provider_id);
  const combined = combineProviderAndModel(providerId, modelId);
  if (combined !== undefined) return combined;

  if (isRecord(record.metadata)) {
    const openrouterMeta = isRecord(record.metadata.openrouter) ? record.metadata.openrouter : undefined;
    const metaModel = asNonEmptyString(openrouterMeta?.model) ?? asNonEmptyString(record.metadata.model);
    if (metaModel !== undefined) return metaModel;
  }

  return undefined;
};

const extractEventAnsweringModel = (event: Record<string, unknown>): string | undefined => {
  if (isRecord(event.part)) {
    const partModel = extractModelFromRecord(event.part);
    if (partModel !== undefined) return partModel;
  }
  if (isRecord(event.message)) {
    const msgModel = extractModelFromRecord(event.message);
    if (msgModel !== undefined) return msgModel;
  }
  if (isRecord(event.info)) {
    const infoModel = extractModelFromRecord(event.info);
    if (infoModel !== undefined) return infoModel;
  }
  return extractModelFromRecord(event);
};

interface MutableModelTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningTokens: number;
  hasReasoning: boolean;
  reportedCostUsd: number;
  hasCost: boolean;
}

const extractOpenCodeUsage = (events: readonly Record<string, unknown>[]): HarnessUsage | undefined => {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;
  let cacheCreationInputTokens = 0;
  let reasoningTokens = 0;
  let hasReasoning = false;
  let costSum = 0;
  let hasCost = false;
  let foundTokens = false;

  const perModel = new Map<string, MutableModelTotals>();

  for (const event of events) {
    if (event.type !== "step_finish") continue;
    const part = isRecord(event.part) ? event.part : undefined;
    const tokensSource =
      part !== undefined && isRecord(part.tokens)
        ? part.tokens
        : isRecord(event.tokens)
          ? event.tokens
          : undefined;
    const cost =
      asFiniteNumber(part?.cost) ??
      asFiniteNumber(event.cost) ??
      asFiniteNumber(part?.cost_usd) ??
      asFiniteNumber(event.cost_usd) ??
      asFiniteNumber(event.total_cost_usd);

    let stepInput = 0;
    let stepOutput = 0;
    let stepCacheRead = 0;
    let stepCacheCreation = 0;
    let stepReasoning: number | undefined;
    let stepHasTokens = false;

    if (tokensSource !== undefined) {
      const rawInput =
        asFiniteNumber(tokensSource.input) ??
        asFiniteNumber(tokensSource.input_tokens) ??
        asFiniteNumber(tokensSource.inputTokens);
      const rawOutput =
        asFiniteNumber(tokensSource.output) ??
        asFiniteNumber(tokensSource.output_tokens) ??
        asFiniteNumber(tokensSource.outputTokens);
      const cacheObj = isRecord(tokensSource.cache) ? tokensSource.cache : undefined;
      const rawCacheRead =
        asFiniteNumber(cacheObj?.read) ??
        asFiniteNumber(tokensSource.cache_read) ??
        asFiniteNumber(tokensSource.cacheRead) ??
        asFiniteNumber(tokensSource.cache_read_input_tokens);
      const rawCacheCreation =
        asFiniteNumber(cacheObj?.write) ??
        asFiniteNumber(tokensSource.cache_write) ??
        asFiniteNumber(tokensSource.cacheWrite) ??
        asFiniteNumber(tokensSource.cache_creation_input_tokens);
      const rawReasoning =
        asFiniteNumber(tokensSource.reasoning) ??
        asFiniteNumber(tokensSource.reasoning_tokens) ??
        asFiniteNumber(tokensSource.reasoningTokens);

      if (
        rawInput !== undefined ||
        rawOutput !== undefined ||
        rawCacheRead !== undefined ||
        rawCacheCreation !== undefined ||
        rawReasoning !== undefined
      ) {
        stepHasTokens = true;
        foundTokens = true;
        stepInput = rawInput ?? 0;
        stepOutput = rawOutput ?? 0;
        stepCacheRead = rawCacheRead ?? 0;
        stepCacheCreation = rawCacheCreation ?? 0;
        stepReasoning = rawReasoning;

        inputTokens += stepInput;
        outputTokens += stepOutput;
        cacheReadInputTokens += stepCacheRead;
        cacheCreationInputTokens += stepCacheCreation;
        if (stepReasoning !== undefined) {
          reasoningTokens += stepReasoning;
          hasReasoning = true;
        }
      }
    }

    if (cost !== undefined) {
      costSum += cost;
      hasCost = true;
    }

    const modelId = extractEventAnsweringModel(event);
    if (modelId !== undefined && (stepHasTokens || cost !== undefined)) {
      let bucket = perModel.get(modelId);
      if (bucket === undefined) {
        bucket = {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          reasoningTokens: 0,
          hasReasoning: false,
          reportedCostUsd: 0,
          hasCost: false,
        };
        perModel.set(modelId, bucket);
      }
      bucket.inputTokens += stepInput;
      bucket.outputTokens += stepOutput;
      bucket.cacheReadInputTokens += stepCacheRead;
      bucket.cacheCreationInputTokens += stepCacheCreation;
      if (stepReasoning !== undefined) {
        bucket.reasoningTokens += stepReasoning;
        bucket.hasReasoning = true;
      }
      if (cost !== undefined) {
        bucket.reportedCostUsd += cost;
        bucket.hasCost = true;
      }
    }
  }

  if (!foundTokens && !hasCost) return undefined;

  const byModel: HarnessModelUsage[] = [];
  for (const [modelId, totals] of perModel.entries()) {
    const modelTotal =
      totals.inputTokens +
      totals.outputTokens +
      totals.cacheReadInputTokens +
      totals.cacheCreationInputTokens +
      (totals.hasReasoning ? totals.reasoningTokens : 0);
    byModel.push({
      modelId,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cacheReadInputTokens: totals.cacheReadInputTokens,
      cacheCreationInputTokens: totals.cacheCreationInputTokens,
      ...(totals.hasReasoning ? { reasoningTokens: totals.reasoningTokens } : {}),
      totalTokens: modelTotal,
      ...(totals.hasCost ? { reportedCostUsd: sumUsd(totals.reportedCostUsd) } : {}),
    });
  }

  const totalTokens =
    inputTokens +
    outputTokens +
    cacheReadInputTokens +
    cacheCreationInputTokens +
    (hasReasoning ? reasoningTokens : 0);

  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    ...(hasReasoning ? { reasoningTokens } : {}),
    totalTokens,
    ...(hasCost ? { reportedCostUsd: sumUsd(costSum) } : {}),
    ...(byModel.length > 0 ? { byModel } : {}),
  };
};

const extractOpenCodeEvidence = (events: readonly Record<string, unknown>[]): HarnessEvidence => {
  let clientVersion: string | undefined;
  let sessionId: string | undefined;
  const answeredBy: string[] = [];
  const usageFor: string[] = [];
  let turns = 0;

  for (const event of events) {
    clientVersion ??= asNonEmptyString(event.version) ?? asNonEmptyString(event.cli_version);
    const part = isRecord(event.part) ? event.part : undefined;
    sessionId ??=
      asNonEmptyString(event.sessionID) ??
      asNonEmptyString(event.session_id) ??
      asNonEmptyString(part?.sessionID);

    if (event.type === "step_start") {
      // Never treat step_start as answering-model proof (request echo only).
      continue;
    }

    if (event.type === "step_finish") {
      turns += 1;
      const model = extractEventAnsweringModel(event);
      if (model !== undefined) {
        answeredBy.push(model);
        usageFor.push(model);
      }
      continue;
    }

    if (event.type === "text" || event.type === "assistant" || (event.type === "message" && event.role === "assistant")) {
      const model = extractEventAnsweringModel(event);
      if (model !== undefined) {
        answeredBy.push(model);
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

const extractFinalStepText = (events: readonly Record<string, unknown>[]): string | undefined => {
  let currentStepChunks: string[] = [];
  let lastNonEmptyText: string | undefined;

  for (const event of events) {
    if (event.type === "step_start") {
      currentStepChunks = [];
      continue;
    }
    if (event.type === "text") {
      const part = isRecord(event.part) ? event.part : undefined;
      const text = part !== undefined ? asString(part.text) : asString(event.text);
      if (text !== undefined) {
        currentStepChunks.push(text);
        const joined = currentStepChunks.join("");
        if (joined !== "") {
          lastNonEmptyText = joined;
        }
      }
    }
  }

  return lastNonEmptyText;
};

/** Parses a single OpenCode `--format json` JSONL stream line into normalised stream events. */
export const parseOpenCodeStreamLine = (line: string): readonly HarnessStreamEvent[] => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return [];
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!isRecord(value)) return [];
  const part = isRecord(value.part) ? value.part : undefined;

  if (value.type === "step_start") {
    const sessionId =
      asNonEmptyString(value.sessionID) ??
      asNonEmptyString(value.session_id) ??
      asNonEmptyString(part?.sessionID);
    return sessionId !== undefined ? [{ type: "session_id", sessionId }] : [];
  }

  if (value.type === "text" && part?.type === "text" && typeof part.text === "string") {
    return [
      { type: "text", text: part.text },
      { type: "result", result: part.text },
    ];
  }

  if (value.type === "tool_use" && part?.type === "tool") {
    const toolName = asNonEmptyString(part.tool);
    if (toolName === undefined) return [];
    const state = isRecord(part.state) ? part.state : undefined;
    if (state?.status !== "completed" || state.input === undefined) return [];
    const argField = OPENCODE_TOOL_ARG_FIELDS[toolName];
    const inputObj = isRecord(state.input) ? state.input : undefined;
    const argValue = argField !== undefined && inputObj !== undefined ? inputObj[argField] : undefined;
    const args = typeof argValue === "string" ? argValue : JSON.stringify(state.input);
    return [{ type: "tool_call", name: toolName, args }];
  }

  if (value.type === "error") {
    const details = extractOpenCodeError(value);
    return [{ type: "error", message: details.message }];
  }

  return [];
};

export const opencodeAdapter: HarnessAdapter = {
  id: "opencode",

  prepareCommand(invocation: HarnessInvocation): PrepareCommandResult {
    const invalid = validateHarnessInvocation("opencode", invocation);
    if (invalid !== undefined) return invalid;

    const strippedModel = stripOpenRouterPrefix(invocation.modelId);
    if (strippedModel === "") {
      return {
        ok: false,
        errorCode: "model-unavailable",
        detail: `invalid OpenRouter model ID "${invocation.modelId}"`,
      };
    }

    const runtimeConfig = buildOpenCodeRuntimeConfig([invocation.modelId], invocation.mode);

    return {
      ok: true,
      prepared: {
        harness: "opencode",
        command: buildOpenCodeCommand(invocation),
        stdin: invocation.prompt,
        env: {
          ...invocation.env,
          [OPENCODE_CONFIG_CONTENT_ENV]: JSON.stringify(runtimeConfig),
          [OPENCODE_DISABLE_AUTOUPDATE_ENV]: "1",
        },
        captureSessions: false,
        limitReport: buildLimitReport("opencode", invocation.limits, invocation.registry),
      },
    };
  },

  parseStreamLine(line: string): readonly HarnessStreamEvent[] {
    return parseOpenCodeStreamLine(line);
  },

  parseOutput(raw: HarnessRawExecution, invocation: HarnessInvocation): HarnessRunResult {
    const limitReport = buildLimitReport("opencode", invocation.limits, invocation.registry);
    const events = parseJsonObjectLines(raw.lines);
    const evidence = extractOpenCodeEvidence(events);
    const usage = extractOpenCodeUsage(events);
    const durationPart = raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {};
    const usagePart = usage !== undefined ? { usage } : {};

    if (raw.timedOut) {
      return {
        ok: false,
        harness: "opencode",
        errorCode: "timeout",
        detail: raw.error ?? `opencode exceeded wall-clock timeout of ${invocation.limits.timeoutMs}ms`,
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    const errorEvent = events.find((e) => e.type === "error");
    if (errorEvent !== undefined) {
      const details = extractOpenCodeError(errorEvent);
      return {
        ok: false,
        harness: "opencode",
        errorCode: classifyOpenCodeError(details),
        detail: details.message,
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    const lastStepFinish = events.findLast((e) => e.type === "step_finish");
    if (lastStepFinish !== undefined) {
      const part = isRecord(lastStepFinish.part) ? lastStepFinish.part : undefined;
      const reason = asNonEmptyString(part?.reason)?.toLowerCase();
      if (reason === "error") {
        const errorRecord =
          part !== undefined && part.error !== undefined
            ? part
            : lastStepFinish.error !== undefined
              ? lastStepFinish
              : { error: "opencode step finished with error" };
        const details = extractOpenCodeError(errorRecord);
        return {
          ok: false,
          harness: "opencode",
          errorCode: classifyOpenCodeError(details),
          detail: details.message,
          evidence,
          ...usagePart,
          limitReport,
          ...durationPart,
        };
      }

      const text = extractFinalStepText(events);
      if (text !== undefined) {
        if (raw.exitCode !== undefined && raw.exitCode !== 0) {
          return {
            ok: false,
            harness: "opencode",
            errorCode: "provider-error",
            detail: `opencode reported an answer but exited with code ${raw.exitCode}`,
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
              harness: "opencode",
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
            harness: "opencode",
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
          harness: "opencode",
          output: text,
          ...(structured.structuredOutput !== undefined ? { structuredOutput: structured.structuredOutput } : {}),
          evidence,
          ...usagePart,
          limitReport,
          ...durationPart,
        };
      }
    }

    const fallbackText = [raw.error, raw.stderr].filter((s): s is string => s !== undefined && s.trim() !== "").join(" ");
    if (fallbackText !== "") {
      return {
        ok: false,
        harness: "opencode",
        errorCode: classifyOpenCodeError({ message: fallbackText }),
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
        harness: "opencode",
        errorCode: "provider-error",
        detail: `opencode exited with code ${raw.exitCode} and produced no completed step`,
        evidence,
        ...usagePart,
        limitReport,
        ...durationPart,
      };
    }

    return {
      ok: false,
      harness: "opencode",
      errorCode: "malformed-result",
      detail: "no completed opencode step_finish with text output could be parsed",
      evidence,
      ...usagePart,
      limitReport,
      ...durationPart,
    };
  },
};
