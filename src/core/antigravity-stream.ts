/**
 * Pure reader for the `event`-keyed stream-json protocol of Antigravity `agy` 1.6.
 *
 * Shared by the harness adapter, the preflight classifier, and the live-evidence
 * check so they cannot disagree about what counts as an answer.
 *
 * Two `agy` behaviours make `status: "SUCCESS"` and exit code 0 untrustworthy:
 * - a turn cut off by `--print-timeout` reports SUCCESS plus `finished_reason`;
 * - a turn ended by an auto-denied tool reports SUCCESS with an empty response
 *   plus `denied_actions`.
 */
import { isRecord } from "./primitives.ts";

/**
 * Line appended by the adapter's command after `agy` exits, naming the models
 * Gemini itself reported. `agy` never puts them in its own output: `init.model`
 * only repeats the `--model` argument, so it is never evidence.
 */
export const ANTIGRAVITY_MODEL_EVENT = "sandcastle.answering_model";

export type AntigravityOutcome =
  | { readonly kind: "answer"; readonly text: string; readonly structuredOutput?: unknown }
  | { readonly kind: "error"; readonly message: string; readonly code?: string };

export interface AntigravityRun {
  readonly conversationId?: string;
  /** Payload of the final `result` event. */
  readonly result?: Readonly<Record<string, unknown>>;
  /** Undefined when the output holds no usable result. */
  readonly outcome?: AntigravityOutcome;
  /** Models Gemini reported for this conversation. */
  readonly answeredBy: readonly string[];
  /** Why the answering model could not be read, when the reader said so. */
  readonly modelUnreadReason?: string;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

/** Parses the `AGY_ERROR: {...}` line `agy` writes to stderr. Only a line that starts with it counts. */
export const parseAgyErrorLine = (line: string): { readonly message: string; readonly code?: string } | undefined => {
  const match = /^\s*AGY_ERROR\b:?\s*(.*)$/s.exec(line);
  if (match === null) return undefined;
  const body = match[1] ?? "";
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed)) {
      const code = text(parsed.status);
      return { message: text(parsed.short_error) ?? body, ...(code !== undefined ? { code } : {}) };
    }
  } catch {
    // Fall back to the raw text.
  }
  return { message: text(body) ?? "antigravity error" };
};

const deniedActions = (result: Readonly<Record<string, unknown>>): string[] =>
  Array.isArray(result.denied_actions)
    ? result.denied_actions.flatMap((entry: unknown) => {
        const name = isRecord(entry) ? (text(entry.display_name) ?? text(entry.action)) : undefined;
        return name === undefined ? [] : [name];
      })
    : [];

/** Interprets the payload of one `result` event. */
export const readAntigravityResult = (result: Readonly<Record<string, unknown>>): AntigravityOutcome | undefined => {
  if (result.status !== "SUCCESS") {
    return { kind: "error", message: text(result.error) ?? `status ${String(result.status)}` };
  }
  const finishedReason = text(result.finished_reason);
  if (finishedReason === "print_timeout") {
    return { kind: "error", message: "agy hit its print timeout before the turn finished", code: "timeout" };
  }
  if (finishedReason !== undefined) {
    return { kind: "error", message: `agy stopped before the turn finished (${finishedReason})` };
  }
  const response = text(result.response);
  const structuredOutput = result.structured_output;
  if (response === undefined && structuredOutput === undefined) {
    const denied = deniedActions(result);
    return denied.length === 0
      ? undefined
      : { kind: "error", message: `agy ended the turn without an answer after refusing a tool: ${denied.join(", ")}` };
  }
  return {
    kind: "answer",
    text: response ?? JSON.stringify(structuredOutput),
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
  };
};

const parseEvents = (lines: readonly string[]): Record<string, unknown>[] =>
  lines.flatMap((line) => {
    if (!line.trimStart().startsWith("{")) return [];
    try {
      const value: unknown = JSON.parse(line);
      return isRecord(value) ? [value] : [];
    } catch {
      return [];
    }
  });

export const readAntigravityRun = (lines: readonly string[]): AntigravityRun => {
  const events = parseEvents(lines);
  const resultEvent = events.findLast((event) => event.event === "result");
  const result = isRecord(resultEvent?.result) ? resultEvent.result : undefined;
  const conversationId =
    text(result?.conversation_id) ?? text(events.find((event) => event.event === "init")?.conversation_id);

  // Subagents keep their own conversations, so only this run's own record counts.
  const reports = events.filter((event) => event.event === ANTIGRAVITY_MODEL_EVENT);
  const own = reports.findLast((event) => conversationId !== undefined && event.conversation_id === conversationId);
  const answeredBy = Array.isArray(own?.models)
    ? [...new Set(own.models.flatMap((model: unknown) => text(model) ?? []))]
    : [];
  const modelUnreadReason = reports.map((event) => text(event.error)).find((reason) => reason !== undefined);

  const agyError = lines.map(parseAgyErrorLine).find((error) => error !== undefined);
  const outcome: AntigravityOutcome | undefined =
    agyError !== undefined ? { kind: "error", ...agyError } : result === undefined ? undefined : readAntigravityResult(result);

  return {
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    answeredBy,
    ...(answeredBy.length === 0 && modelUnreadReason !== undefined ? { modelUnreadReason } : {}),
  };
};
