/**
 * Hardened Antigravity (`agy`) headless harness adapter for the `agy` 1.6 protocol.
 *
 * - Authenticates strictly via `GEMINI_API_KEY` (`api-key`) or
 *   `ANTIGRAVITY_OAUTH_TOKEN` (`subscription`) with zero silent fallback.
 * - Subscription mode signs in through files in the container's home directory
 *   (see `antigravity-subscription-auth.ts`).
 * - Passes inline session settings (`--settings`) for the Gemini API provider
 *   (`api-key` only) and permissions instead of scripting temporary home
 *   settings files.
 * - Uses explicit unattended flags (`--mode auto --dangerously-skip-permissions`)
 *   for `implement`/`fix`. Every other mode is read-only through deny rules.
 * - Never uses `--mode plan`: in headless `agy` 1.6 it restricts nothing. It only
 *   prepends a `/plan` instruction, which makes reviewers and PR writers try to
 *   write a plan file and answer about that instead of the task.
 * - Enforces native `--json-schema` for structured outputs (e.g., review verdicts).
 * - Delivers prompts via NDJSON `stream-json` user events on stdin.
 * - Verifies the answering model from what Gemini reported, read back from
 *   `agy`'s conversation store (see `antigravity-answering-model.ts`).
 */
import {
  parseAgyErrorLine,
  readAntigravityResult,
  readAntigravityRun,
  type AntigravityRun,
} from "../core/antigravity-stream.ts";
import {
  buildLimitReport,
  classifyHarnessErrorText,
  resolveStructuredOutput,
  validateHarnessInvocation,
  verifyAnsweringModel,
  type HarnessAdapter,
  type HarnessErrorCode,
  type HarnessEvidence,
  type HarnessInvocation,
  type HarnessInvocationMode,
  type HarnessRawExecution,
  type HarnessRunResult,
  type HarnessStreamEvent,
  type HarnessUsage,
  type PrepareCommandResult,
} from "../core/harness-runner.ts";
import { getDefaultRegistry, type CredentialMode } from "../core/harness-registry.ts";
import { isRecord } from "../core/primitives.ts";
import { withAnsweringModelReport } from "./antigravity-answering-model.ts";
import { withSubscriptionAuth } from "./antigravity-subscription-auth.ts";
import { shellQuote } from "./shell-quote.ts";

/**
 * Actions refused in read-only modes. Headless `agy` already refuses anything it
 * would have to ask about, but then ends the whole turn with an empty answer. An
 * explicit deny rule returns the refusal to the model, which carries on.
 */
const READ_ONLY_DENIED_ACTIONS = ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"] as const;

const isReadOnly = (mode: HarnessInvocationMode): boolean => mode !== "implement" && mode !== "fix";

/** `modelProvider: "gemini"` selects the Gemini API, which bills an API key, so a subscription must not set it. */
const settingsArgs = (mode: HarnessInvocationMode, credentialMode: CredentialMode): readonly string[] => {
  const settings = {
    ...(credentialMode === "api-key" ? { modelProvider: "gemini" } : {}),
    ...(isReadOnly(mode) ? { permissions: { deny: READ_ONLY_DENIED_ACTIONS } } : {}),
  };
  return Object.keys(settings).length === 0 ? [] : ["--settings", shellQuote(JSON.stringify(settings))];
};

const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** Encodes a prompt as a single Antigravity `stream-json` user event on stdin. */
export const antigravityStdin = (prompt: string): string =>
  `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`;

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
    ...settingsArgs(invocation.mode, invocation.credentialMode),
    "--model",
    shellQuote(invocation.modelId),
    ...(invocation.effort !== undefined ? ["--effort", invocation.effort] : []),
    "--print-timeout",
    `${timeoutSeconds}s`,
  ];

  if (isReadOnly(invocation.mode)) {
    args.push("--disable-slash-commands");
  } else {
    args.push("--mode", "auto", "--dangerously-skip-permissions");
  }

  if (invocation.outputSchema !== undefined) {
    args.push("--json-schema", shellQuote(JSON.stringify(invocation.outputSchema)));
  }

  const command = withAnsweringModelReport(args.join(" "));
  if (invocation.credentialMode !== "subscription") return command;
  const slot = (invocation.registry ?? getDefaultRegistry()).harnesses.antigravity.credentials.subscription;
  if (slot === undefined) throw new Error("the registry defines no antigravity subscription credential");
  return withSubscriptionAuth(command, slot.containerEnvVar);
};

/**
 * `agy` counts cached input separately from `input_tokens`, and counts thinking
 * inside `output_tokens`. It reports no cost.
 */
const extractUsage = (result: AntigravityRun["result"]): HarnessUsage | undefined => {
  const usage = isRecord(result?.usage) ? result.usage : undefined;
  const inputTokens = asFiniteNumber(usage?.input_tokens);
  const outputTokens = asFiniteNumber(usage?.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cacheReadInputTokens = asFiniteNumber(usage?.cache_read_tokens) ?? 0;
  const reasoningTokens = asFiniteNumber(usage?.thinking_tokens);
  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens: 0,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    totalTokens: inputTokens + outputTokens + cacheReadInputTokens,
  };
};

const extractEvidence = (run: AntigravityRun): HarnessEvidence => {
  const turns = asFiniteNumber(run.result?.num_turns);
  return {
    ...(run.conversationId !== undefined ? { sessionId: run.conversationId } : {}),
    answeredBy: run.answeredBy,
    usageFor: [],
    ...(turns !== undefined ? { turns } : {}),
  };
};

export const parseAntigravityStreamLine = (line: string): readonly HarnessStreamEvent[] => {
  const agyError = parseAgyErrorLine(line);
  if (agyError !== undefined) return [{ type: "error", message: agyError.message }];
  if (!line.trimStart().startsWith("{")) return [];
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isRecord(value)) return [];
  if (value.event === "init" && typeof value.conversation_id === "string") {
    return [{ type: "session_id", sessionId: value.conversation_id }];
  }
  if (value.event !== "result" || !isRecord(value.result)) return [];
  const outcome = readAntigravityResult(value.result);
  if (outcome === undefined) return [{ type: "error", message: "antigravity returned an empty answer" }];
  return outcome.kind === "answer"
    ? [{ type: "result", result: outcome.text }]
    : [{ type: "error", message: outcome.message }];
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
    const run = readAntigravityRun(raw.lines);
    const usage = extractUsage(run.result);
    const common = {
      harness: "antigravity",
      evidence: extractEvidence(run),
      ...(usage !== undefined ? { usage } : {}),
      limitReport: buildLimitReport("antigravity", invocation.limits, invocation.registry),
      ...(raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {}),
    } as const;
    const fail = (errorCode: HarnessErrorCode, detail: string): HarnessRunResult => ({
      ok: false,
      errorCode,
      detail,
      ...common,
    });

    if (raw.timedOut) {
      return fail("timeout", raw.error ?? `antigravity exceeded wall-clock timeout of ${invocation.limits.timeoutMs}ms`);
    }

    const { outcome } = run;
    if (outcome?.kind === "error") {
      return fail(classifyHarnessErrorText(outcome.message, outcome.code), outcome.message);
    }
    if (outcome === undefined) {
      if (run.result !== undefined) {
        return fail("malformed-result", "antigravity result event contained neither response text nor structured_output");
      }
      const fallbackText = [raw.error, raw.stderr].filter((s) => s !== undefined && s.trim() !== "").join(" ");
      if (fallbackText !== "") return fail(classifyHarnessErrorText(fallbackText), fallbackText);
      if (raw.exitCode !== undefined && raw.exitCode !== 0) {
        return fail("provider-error", `antigravity exited with code ${raw.exitCode} and produced no result`);
      }
      return fail("malformed-result", "no antigravity result event could be parsed from output");
    }

    if (raw.exitCode !== undefined && raw.exitCode !== 0) {
      return fail("provider-error", `antigravity reported a result but exited with code ${raw.exitCode}`);
    }

    if (invocation.verifyAnsweringModel !== false) {
      const modelCheck = verifyAnsweringModel(
        invocation.modelId,
        common.evidence,
        invocation.effort !== undefined ? { expectedEffort: invocation.effort } : undefined,
      );
      if (!modelCheck.ok) {
        const reason = run.modelUnreadReason === undefined ? "" : ` (${run.modelUnreadReason})`;
        return fail(modelCheck.errorCode, `${modelCheck.detail}${reason}`);
      }
    }

    const structured = resolveStructuredOutput(
      outcome.text,
      outcome.structuredOutput,
      invocation.outputSchema !== undefined,
    );
    if (!structured.ok) return fail("malformed-result", structured.detail);

    return {
      ok: true,
      output: outcome.text,
      ...(structured.structuredOutput !== undefined ? { structuredOutput: structured.structuredOutput } : {}),
      ...common,
    };
  },
};
