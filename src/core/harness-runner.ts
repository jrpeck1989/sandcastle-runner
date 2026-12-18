/**
 * Unified `HarnessRunner` & `HarnessAdapter` port, normalised result/usage/cost
 * schema, answering-model verification, error classification, and wall-clock
 * timeout enforcement.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import { validateContainerEnv } from "./harness-credentials.ts";
import {
  getDefaultRegistry,
  isValidLimits,
  isValidModelId,
  type CredentialMode,
  type ExecutionLimits,
  type HarnessId,
  type HarnessRegistry,
  type ReasoningEffort,
} from "./harness-registry.ts";
import { isRecord } from "./primitives.ts";

export const HARNESS_INVOCATION_MODES = ["probe", "implement", "fix", "review", "pr-writer"] as const;
export type HarnessInvocationMode = (typeof HARNESS_INVOCATION_MODES)[number];

export const HARNESS_ERROR_CODES = [
  "missing-access",
  "model-unavailable",
  "model-mismatch",
  "timeout",
  "malformed-result",
  "provider-error",
] as const;
export type HarnessErrorCode = (typeof HARNESS_ERROR_CODES)[number];

export interface HarnessInvocation {
  readonly harness: HarnessId;
  readonly mode: HarnessInvocationMode;
  readonly modelId: string;
  readonly prompt: string;
  readonly credentialMode: CredentialMode;
  /** Container environment variables; must contain exclusively this harness's active credential. */
  readonly env: Readonly<Record<string, string>>;
  readonly limits: ExecutionLimits;
  readonly effort?: ReasoningEffort;
  /** Optional JSON Schema for structured output enforcement (e.g., review verdicts). */
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /** Optional pre-written schema file path inside the sandbox for CLIs that read schemas from disk. */
  readonly outputSchemaPath?: string;
  /** Whether answering-model verification is required on live output (defaults to true). */
  readonly verifyAnsweringModel?: boolean;
  /** Optional custom registry override for credential/limit metadata lookup. */
  readonly registry?: HarnessRegistry;
}

export interface HarnessLimitReport {
  readonly timeoutMs: number;
  readonly timeoutEnforcement: "orchestrator-abort" | "orchestrator-and-client-flag";
  readonly maxTurns: number;
  readonly maxTurnsEnforcement: "client-flag" | "not-supported";
  readonly maxBudgetUsd: number;
  readonly maxBudgetUsdEnforcement: "client-flag" | "not-supported";
}

export interface PreparedHarnessCommand {
  readonly harness: HarnessId;
  readonly command: string;
  readonly stdin?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly captureSessions: false;
  readonly limitReport: HarnessLimitReport;
}

export type PrepareCommandResult =
  | { readonly ok: true; readonly prepared: PreparedHarnessCommand }
  | { readonly ok: false; readonly errorCode: HarnessErrorCode; readonly detail: string };

export interface HarnessRawExecution {
  readonly lines: readonly string[];
  readonly stderr?: string;
  readonly exitCode: number | undefined;
  readonly timedOut: boolean;
  readonly durationMs?: number;
  readonly error?: string;
  readonly sandboxFailed?: boolean;
}

export type HarnessStreamEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "result"; readonly result: string }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "session_id"; readonly sessionId: string }
  | { readonly type: "tool_call"; readonly name: string; readonly args: string };

export interface HarnessModelUsage {
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly cacheCreationInputTokens: number;
  readonly reasoningTokens?: number;
  readonly totalTokens: number;
  readonly reportedCostUsd?: number;
}

export interface HarnessUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly cacheCreationInputTokens: number;
  readonly reasoningTokens?: number;
  readonly totalTokens: number;
  readonly reportedCostUsd?: number;
  readonly byModel?: readonly HarnessModelUsage[];
}

export interface HarnessEvidence {
  readonly clientVersion?: string;
  readonly sessionId?: string;
  /** Models explicitly reported as answering (excluding synthetic client messages and request echoes). */
  readonly answeredBy: readonly string[];
  /** Models reported in provider usage accounting (may include background helper models). */
  readonly usageFor: readonly string[];
  readonly turns?: number;
}

export type HarnessRunResult =
  | {
      readonly ok: true;
      readonly harness: HarnessId;
      readonly output: string;
      readonly structuredOutput?: unknown;
      readonly evidence: HarnessEvidence;
      readonly usage?: HarnessUsage;
      readonly limitReport: HarnessLimitReport;
      readonly durationMs?: number;
    }
  | {
      readonly ok: false;
      readonly harness: HarnessId;
      readonly errorCode: HarnessErrorCode;
      readonly detail: string;
      readonly evidence: HarnessEvidence;
      readonly usage?: HarnessUsage;
      readonly limitReport: HarnessLimitReport;
      readonly durationMs?: number;
    };

export type HarnessCommandExecutor = (
  prepared: PreparedHarnessCommand,
  options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
) => Promise<HarnessRawExecution>;

export interface HarnessAdapter {
  readonly id: HarnessId;
  prepareCommand(invocation: HarnessInvocation): PrepareCommandResult;
  parseStreamLine(line: string): readonly HarnessStreamEvent[];
  parseOutput(raw: HarnessRawExecution, invocation: HarnessInvocation): HarnessRunResult;
}

export interface HarnessRunner {
  readonly harness: HarnessId;
  run(invocation: HarnessInvocation, options?: { readonly signal?: AbortSignal }): Promise<HarnessRunResult>;
}

const KNOWN_ROUTING_PREFIXES = new Set([
  "openrouter",
  "anthropic",
  "openai",
  "google",
  "gemini",
  "models",
  "deepseek",
  "x-ai",
  "xai",
  "meta-llama",
  "mistralai",
  "qwen",
  "cohere",
  "vertex",
  "bedrock",
  "azure",
]);

const EFFORT_SUFFIX_NAMES = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

export interface ParsedModelIdentity {
  readonly raw: string;
  readonly base: string;
  readonly snapshot?: string;
  readonly contextWindow?: string;
  readonly effort?: string;
}

/**
 * Parses a model identifier into its canonical base model plus optional
 * snapshot date (`-YYYYMMDD` / `-YYYY-MM-DD`), context-window tag (`[1m]`),
 * and effort suffix (`-high`, `:high`, `(high)`).
 */
export const parseModelIdentity = (modelId: string): ParsedModelIdentity => {
  const trimmed = modelId.trim();
  if (trimmed === "") return { raw: modelId, base: "" };

  let normalized = trimmed.toLowerCase();

  // Strip known provider/routing prefixes (e.g. "openrouter/deepseek/...", "models/gemini-...").
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  while (segments.length > 1 && KNOWN_ROUTING_PREFIXES.has(segments[0] ?? "")) {
    segments.shift();
  }
  normalized = segments.join("/");

  let snapshot: string | undefined;
  let contextWindow: string | undefined;
  let effort: string | undefined;

  let changed = true;
  while (changed) {
    changed = false;

    const bracketMatch = /\[([^\]]+)\]$/.exec(normalized);
    if (bracketMatch !== null) {
      contextWindow ??= bracketMatch[1]?.trim();
      normalized = normalized.slice(0, bracketMatch.index).trim();
      changed = true;
      continue;
    }

    const parenEffort = /\s*\((none|low|medium|high|xhigh|max)\)$/.exec(normalized);
    if (parenEffort !== null) {
      effort ??= parenEffort[1];
      normalized = normalized.slice(0, parenEffort.index).trim();
      changed = true;
      continue;
    }

    const colonIndex = normalized.lastIndexOf(":");
    if (colonIndex > 0) {
      const suffix = normalized.slice(colonIndex + 1);
      if (EFFORT_SUFFIX_NAMES.has(suffix)) {
        effort ??= suffix;
        normalized = normalized.slice(0, colonIndex);
        changed = true;
        continue;
      }
    }

    const isoDate = /-(\d{4}-\d{2}-\d{2})$/.exec(normalized);
    if (isoDate !== null) {
      snapshot ??= isoDate[1]?.replaceAll("-", "");
      normalized = normalized.slice(0, isoDate.index);
      changed = true;
      continue;
    }

    const compactDate = /-(\d{8})$/.exec(normalized);
    if (compactDate !== null) {
      snapshot ??= compactDate[1];
      normalized = normalized.slice(0, compactDate.index);
      changed = true;
      continue;
    }

    const dashEffort = /-(none|low|medium|high|xhigh|max)$/.exec(normalized);
    if (dashEffort !== null) {
      effort ??= dashEffort[1];
      normalized = normalized.slice(0, dashEffort.index);
      changed = true;
    }
  }

  // Normalise minor version dot vs hyphen (e.g. "5.5" <-> "5-5").
  const base = normalized.replace(/(\d)\.(\d)/g, "$1-$2");

  return {
    raw: modelId,
    base,
    ...(snapshot !== undefined ? { snapshot } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
};

export interface ModelMatchOptions {
  readonly expectedEffort?: ReasoningEffort;
}

/**
 * True when a harness's reported answering model matches the requested model ID.
 *
 * Accepts dated snapshots (`-YYYYMMDD`, `-YYYY-MM-DD`), context-window suffixes
 * (`[1m]`), routing prefixes (`openrouter/`, `models/`), and effort suffixes
 * (`-high`, `:high`, `(high)`), while failing fast on silent model substitution,
 * pinned snapshot mismatch, context-window conflict, or silent effort downgrade.
 */
export const matchesAnsweringModel = (
  requested: string,
  reported: string,
  options?: ModelMatchOptions,
): boolean => {
  const req = parseModelIdentity(requested);
  const rep = parseModelIdentity(reported);
  if (req.base === "" || rep.base === "") return false;
  if (req.base !== rep.base) return false;

  if (req.snapshot !== undefined && rep.snapshot !== req.snapshot) {
    return false;
  }

  if (req.contextWindow !== undefined && rep.contextWindow !== undefined && req.contextWindow !== rep.contextWindow) {
    return false;
  }

  const requiredEffort = req.effort ?? options?.expectedEffort;
  if (requiredEffort !== undefined && rep.effort !== undefined && requiredEffort !== rep.effort) {
    return false;
  }

  return true;
};

export type AnsweringModelVerification =
  | { readonly ok: true; readonly answeringModels: readonly string[] }
  | { readonly ok: false; readonly errorCode: "malformed-result" | "model-mismatch"; readonly detail: string };

/**
 * Verifies that the model reported by a live harness matches the requested model.
 *
 * Every model named on an answer must match. If no answer event names a model,
 * falls back to usage accounting (requiring at least one matching model, since
 * usage may also record a helper model). If neither names a model, fails as
 * `malformed-result` so silent substitution cannot slip through unverified.
 */
export const verifyAnsweringModel = (
  requestedModelId: string,
  evidence: Pick<HarnessEvidence, "answeredBy" | "usageFor">,
  options?: ModelMatchOptions,
): AnsweringModelVerification => {
  const { answeredBy, usageFor } = evidence;
  const named = answeredBy.length > 0 ? answeredBy : usageFor;
  if (named.length === 0) {
    return {
      ok: false,
      errorCode: "malformed-result",
      detail: `harness answered without reporting an answering model, so "${requestedModelId}" could not be verified`,
    };
  }

  const matched =
    answeredBy.length > 0
      ? answeredBy.every((model) => matchesAnsweringModel(requestedModelId, model, options))
      : usageFor.some((model) => matchesAnsweringModel(requestedModelId, model, options));

  if (!matched) {
    return {
      ok: false,
      errorCode: "model-mismatch",
      detail: `requested model "${requestedModelId}" but the harness reported ${named.map((m) => `"${m}"`).join(", ")}`,
    };
  }

  return { ok: true, answeringModels: named };
};

const MODEL_UNAVAILABLE_CODES = new Set([
  "model_not_found",
  "not_found_error",
  "invalid_model",
  "unknown_model",
]);

const MISSING_ACCESS_CODES = new Set([
  "authentication_error",
  "authentication_failed",
  "no_credential",
  "permission_error",
  "permission_denied",
  "invalid_api_key",
  "api_key_invalid",
  "unauthenticated",
  "unauthorized",
  "auth_error",
]);

const UNAVAILABLE_PATTERN =
  /model[^\n]{0,60}(not[ _]found|not available|unavailable|does not exist|unknown|not supported|no access)|model_not_found|not_found_error|unknown model|invalid model|issue with the selected model|does not have access to model/i;

const NO_ACCESS_PATTERN =
  /authenticat|unauthori[sz]ed|api[ _-]?key|invalid[ _]credential|permission[ _]denied|permission_error|\b401\b|\b403\b|not logged in|log ?in required|oauth|access token/i;

const TIMEOUT_PATTERN = /\b(timed?\s*out|deadline exceeded|print[- ]timeout)\b/i;

/**
 * Classifies a provider/CLI error message and optional structured error code
 * into the normalised `HarnessErrorCode` vocabulary.
 *
 * Checks `model-unavailable` before `missing-access` because messages like
 * `"model X may not exist or you may not have access to it"` indicate an
 * unavailable model rather than a broken credential.
 */
export const classifyHarnessErrorText = (
  message: string,
  errorTypeOrCode?: string,
): Exclude<HarnessErrorCode, "model-mismatch"> => {
  const normalizedCode = errorTypeOrCode?.trim().toLowerCase();
  if (normalizedCode !== undefined) {
    if (MODEL_UNAVAILABLE_CODES.has(normalizedCode)) return "model-unavailable";
    if (MISSING_ACCESS_CODES.has(normalizedCode)) return "missing-access";
    if (normalizedCode === "timeout" || normalizedCode === "deadline_exceeded") return "timeout";
    if (normalizedCode === "error_max_structured_output_retries") return "malformed-result";
  }

  if (UNAVAILABLE_PATTERN.test(message)) return "model-unavailable";
  if (NO_ACCESS_PATTERN.test(message)) return "missing-access";
  if (TIMEOUT_PATTERN.test(message)) return "timeout";
  return "provider-error";
};

/** Builds the explicit limit-enforcement report for a harness invocation. */
export const buildLimitReport = (
  harnessId: HarnessId,
  limits: ExecutionLimits,
  registry: HarnessRegistry = getDefaultRegistry(),
): HarnessLimitReport => {
  const enforcement = registry.harnesses[harnessId].limitEnforcement;
  return {
    timeoutMs: limits.timeoutMs,
    timeoutEnforcement: enforcement.timeout === "client-flag" ? "orchestrator-and-client-flag" : "orchestrator-abort",
    maxTurns: limits.maxTurns,
    maxTurnsEnforcement: enforcement.maxTurns,
    maxBudgetUsd: limits.maxBudgetUsd,
    maxBudgetUsdEnforcement: enforcement.maxBudgetUsd,
  };
};

/** Validates invocation invariants and credential exclusivity before command preparation. */
export const validateHarnessInvocation = (
  expectedHarness: HarnessId,
  invocation: HarnessInvocation,
): PrepareCommandResult | undefined => {
  if (invocation.harness !== expectedHarness) {
    return {
      ok: false,
      errorCode: "provider-error",
      detail: `adapter "${expectedHarness}" cannot execute invocation for harness "${invocation.harness}"`,
    };
  }
  const rawModelId: unknown = invocation.modelId;
  if (!isValidModelId(rawModelId)) {
    return {
      ok: false,
      errorCode: "model-unavailable",
      detail: `invalid model ID "${String(rawModelId)}"`,
    };
  }
  if (!isValidLimits(invocation.limits)) {
    return {
      ok: false,
      errorCode: "provider-error",
      detail: "execution limits require positive timeoutMs, positive integer maxTurns, and positive maxBudgetUsd",
    };
  }
  const registry = invocation.registry ?? getDefaultRegistry();
  const envProblems = validateContainerEnv(expectedHarness, invocation.env, invocation.credentialMode, registry);
  if (envProblems.length > 0) {
    return {
      ok: false,
      errorCode: "missing-access",
      detail: envProblems.join(" "),
    };
  }
  return undefined;
};

/** Parses valid JSON object lines from a JSONL stream, ignoring non-JSON noise. */
export const parseJsonObjectLines = (lines: readonly string[]): Record<string, unknown>[] =>
  lines.flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return [];
    try {
      const value: unknown = JSON.parse(trimmed);
      return isRecord(value) ? [value] : [];
    } catch {
      return [];
    }
  });

/** Extracts and validates structured JSON output when `outputSchema` was requested. */
export const resolveStructuredOutput = (
  text: string,
  nativeStructured: unknown,
  schemaRequested: boolean,
): { readonly ok: true; readonly structuredOutput?: unknown } | { readonly ok: false; readonly detail: string } => {
  if (nativeStructured !== undefined) {
    return { ok: true, structuredOutput: nativeStructured };
  }
  if (!schemaRequested) {
    return { ok: true };
  }
  try {
    const parsed: unknown = JSON.parse(text.trim());
    return { ok: true, structuredOutput: parsed };
  } catch {
    return { ok: false, detail: "harness returned non-JSON output when a JSON output schema was required" };
  }
};

/**
 * Wraps a `HarnessAdapter` and a `HarnessCommandExecutor` into a `HarnessRunner`.
 *
 * Guarantees:
 * 1. Credential and invocation checks happen before any call to `executor` (zero execution on failure).
 * 2. Wall-clock timeout (`invocation.limits.timeoutMs`) is enforced via `AbortController` + timer.
 */
export const createHarnessRunner = (
  adapter: HarnessAdapter,
  executor: HarnessCommandExecutor,
): HarnessRunner => ({
  harness: adapter.id,
  async run(invocation, options): Promise<HarnessRunResult> {
    const limitReport = buildLimitReport(adapter.id, invocation.limits, invocation.registry);
    const prepared = adapter.prepareCommand(invocation);
    if (!prepared.ok) {
      return {
        ok: false,
        harness: adapter.id,
        errorCode: prepared.errorCode,
        detail: prepared.detail,
        evidence: { answeredBy: [], usageFor: [] },
        limitReport,
      };
    }

    const controller = new AbortController();
    const externalSignal = options?.signal;
    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason);
    };
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const startedAt = Date.now();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeoutPromise = new Promise<HarnessRawExecution>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error(`Harness "${adapter.id}" exceeded wall-clock timeout of ${invocation.limits.timeoutMs}ms`));
        resolve({
          lines: [],
          exitCode: undefined,
          timedOut: true,
          durationMs: Date.now() - startedAt,
          error: `wall-clock timeout of ${invocation.limits.timeoutMs}ms exceeded`,
        });
      }, invocation.limits.timeoutMs);
    });

    const execPromise = executor(prepared.prepared, {
      timeoutMs: invocation.limits.timeoutMs,
      signal: controller.signal,
    }).catch((err: unknown): HarnessRawExecution => ({
      lines: [],
      exitCode: undefined,
      timedOut,
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
      sandboxFailed: !timedOut,
    }));

    try {
      const raw = await Promise.race([execPromise, timeoutPromise]);
      const finalRaw: HarnessRawExecution = {
        ...raw,
        timedOut: raw.timedOut || timedOut,
        durationMs: raw.durationMs ?? Date.now() - startedAt,
      };
      return adapter.parseOutput(finalRaw, invocation);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (externalSignal !== undefined) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  },
});

/** Dispatches an invocation to the matching adapter inside an adapter registry map. */
export const createMultiHarnessRunner = (
  adapters: Readonly<Partial<Record<HarnessId, HarnessAdapter>>>,
  executor: HarnessCommandExecutor,
): { run(invocation: HarnessInvocation, options?: { readonly signal?: AbortSignal }): Promise<HarnessRunResult> } => ({
  async run(invocation, options): Promise<HarnessRunResult> {
    const adapter = adapters[invocation.harness];
    if (adapter === undefined) {
      return {
        ok: false,
        harness: invocation.harness,
        errorCode: "provider-error",
        detail: `no adapter is registered for harness "${invocation.harness}"`,
        evidence: { answeredBy: [], usageFor: [] },
        limitReport: buildLimitReport(invocation.harness, invocation.limits, invocation.registry),
      };
    }
    return createHarnessRunner(adapter, executor).run(invocation, options);
  },
});
