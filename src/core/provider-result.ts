/**
 * Classifies structured output from a preflight probe across all supported
 * harnesses (`claude-code`, `codex`, `antigravity`, `opencode`).
 *
 * A zero exit code is never trusted on its own: every supported CLI can exit 0
 * while reporting an error inside its JSONL stream.
 */
import type { HarnessId } from "./harness-registry.ts";
import type { RoleLiveProof } from "./live-proof.ts";
import { isRecord } from "./primitives.ts";

export const PROBE_FAILURES = [
  "invalid-selection",
  "unverified-model-id",
  "missing-access",
  "credential-leak",
  "harness-check",
  "sandbox-failure",
  "timeout",
  "model-unavailable",
  "provider-error",
  "malformed-result",
  "unexpected-answer",
  "model-mismatch",
] as const;
export type ProbeFailure = (typeof PROBE_FAILURES)[number];

/** What one probe run produced, as captured by an adapter. */
export interface ProbeRun {
  readonly lines: readonly string[];
  readonly exitCode: number | undefined;
  readonly timedOut: boolean;
  /** Set when the sandbox or runtime itself failed before the harness produced a result. */
  readonly error?: string;
  readonly sandboxFailed?: boolean;
  /** Opaque live proof minted ONLY by the live sandbox probe adapter. */
  readonly liveProof?: RoleLiveProof;
}

export type ProbeVerdict =
  | { readonly ok: true; readonly answer: string }
  | { readonly ok: false; readonly failure: ProbeFailure; readonly detail: string };

export type FinalResult =
  | { readonly kind: "answer"; readonly text: string; readonly structuredOutput?: unknown }
  | { readonly kind: "error"; readonly text: string };

const jsonLines = (lines: readonly string[]): Record<string, unknown>[] =>
  lines.flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line);
      return isRecord(value) ? [value] : [];
    } catch {
      return [];
    }
  });

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const errorText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (isRecord(value)) return str(value.message) ?? str(value.type) ?? JSON.stringify(value);
  return "unknown error";
};

const claudeFinal = (events: readonly Record<string, unknown>[]): FinalResult | undefined => {
  const result = events.findLast((event) => event.type === "result");
  if (result === undefined) return undefined;
  if (result.is_error === true || result.subtype !== "success") {
    const text = str(result.result) ?? str(result.subtype) ?? "error result";
    const apiError = str(result.api_error_type);
    return { kind: "error", text: apiError === undefined ? text : `${text} (${apiError})` };
  }
  const text = str(result.result);
  const structuredOutput = result.structured_output;
  if (text === undefined && structuredOutput === undefined) return undefined;
  return {
    kind: "answer",
    text: text ?? JSON.stringify(structuredOutput),
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
  };
};

const codexFinal = (events: readonly Record<string, unknown>[]): FinalResult | undefined => {
  const failure = events.find((event) => event.type === "turn.failed" || event.type === "error");
  if (failure !== undefined) {
    return { kind: "error", text: errorText(failure.type === "error" ? failure.message : failure.error) };
  }
  if (!events.some((event) => event.type === "turn.completed")) return undefined;
  const message = events.findLast(
    (event) => event.type === "item.completed" && isRecord(event.item) && event.item.type === "agent_message",
  );
  const text = message !== undefined && isRecord(message.item) ? str(message.item.text) : undefined;
  return text === undefined ? undefined : { kind: "answer", text };
};

const antigravityFinal = (
  events: readonly Record<string, unknown>[],
  lines: readonly string[],
): FinalResult | undefined => {
  const agyError = lines.find((line) => line.includes("AGY_ERROR"));
  if (agyError !== undefined) return { kind: "error", text: agyError };
  const result = events.findLast((event) => event.type === "result");
  if (result === undefined) return undefined;
  if (result.status !== "success") {
    return { kind: "error", text: errorText(result.error ?? result.status) };
  }
  const text = str(result.response);
  const structuredOutput = result.structured_output;
  if (text === undefined && structuredOutput === undefined) return undefined;
  return {
    kind: "answer",
    text: text ?? JSON.stringify(structuredOutput),
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
  };
};

const opencodeFinal = (events: readonly Record<string, unknown>[]): FinalResult | undefined => {
  const failure = events.find((event) => event.type === "error");
  if (failure !== undefined) {
    return { kind: "error", text: errorText(failure.error ?? failure.message) };
  }
  const textParts = events
    .filter((event) => event.type === "text" && isRecord(event.part) && typeof event.part.text === "string")
    .map((event) => (event.part as Record<string, unknown>).text as string);
  if (textParts.length === 0) return undefined;
  return { kind: "answer", text: textParts.join("") };
};

const UNAVAILABLE =
  /model[^\n]{0,40}(not[ _]found|not available|unavailable|does not exist|unknown|not supported|no access)|model_not_found|not_found_error|unknown model|invalid model|issue with the selected model|no endpoints found|zero data retention|zdr/i;
const NO_ACCESS =
  /authenticat|unauthori[sz]ed|api[ _-]?key|invalid[ _]credential|permission[ _]denied|permission_error|\b401\b|\b403\b|not logged in|log ?in required/i;

const classifyError = (text: string): ProbeVerdict => {
  if (UNAVAILABLE.test(text)) return { ok: false, failure: "model-unavailable", detail: text };
  if (NO_ACCESS.test(text)) return { ok: false, failure: "missing-access", detail: text };
  return { ok: false, failure: "provider-error", detail: text };
};

/** Extracts the harness's final answer or error from structured JSONL output. */
export const finalResult = (harness: HarnessId, lines: readonly string[]): FinalResult | undefined => {
  const events = jsonLines(lines);
  switch (harness) {
    case "claude-code":
      return claudeFinal(events);
    case "codex":
      return codexFinal(events);
    case "antigravity":
      return antigravityFinal(events, lines);
    case "opencode":
      return opencodeFinal(events);
  }
};

export const classifyProbe = (harness: HarnessId, run: ProbeRun, expectedAnswer: string): ProbeVerdict => {
  if (run.sandboxFailed === true) {
    return { ok: false, failure: "sandbox-failure", detail: run.error ?? "the sandbox failed" };
  }
  if (run.timedOut) {
    return { ok: false, failure: "timeout", detail: "the harness did not finish within the time limit" };
  }

  const final = finalResult(harness, run.lines);

  if (final?.kind === "error") return classifyError(final.text);
  if (final === undefined) {
    if (run.error !== undefined) return classifyError(run.error);
    if (run.exitCode !== undefined && run.exitCode !== 0) {
      return {
        ok: false,
        failure: "provider-error",
        detail: `the harness exited with code ${run.exitCode} and no result`,
      };
    }
    return {
      ok: false,
      failure: "malformed-result",
      detail: `no ${harness} result could be read from the output`,
    };
  }
  if (run.exitCode !== undefined && run.exitCode !== 0) {
    return {
      ok: false,
      failure: "provider-error",
      detail: `the harness reported an answer but exited with code ${run.exitCode}`,
    };
  }
  if (final.text.trim() !== expectedAnswer) {
    return { ok: false, failure: "unexpected-answer", detail: `expected "${expectedAnswer}"` };
  }
  return { ok: true, answer: final.text.trim() };
};
