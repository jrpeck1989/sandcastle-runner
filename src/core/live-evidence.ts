/**
 * Extracts answering-model evidence from live harness JSONL output and
 * verifies that the answering model matches the requested model ID.
 * Silent model substitution by a provider or CLI fails the role.
 */
import { matchesRequestedModel, type HarnessId } from "./harness-registry.ts";
import { isRecord } from "./primitives.ts";
import type { ProbeFailure } from "./provider-result.ts";

export interface ClientEvidence {
  readonly clientVersion?: string;
  /** Every model named on an answer (excluding synthetic client messages). */
  readonly answeredBy: readonly string[];
  /** Every model reported in usage entries. */
  readonly usageFor: readonly string[];
  readonly turns?: number;
  readonly costUsd?: number;
}

export type ModelCheck =
  | { readonly ok: true; readonly answer: string }
  | { readonly ok: false; readonly failure: ProbeFailure; readonly detail: string };

const SYNTHETIC = "<synthetic>";

const parseEvents = (lines: readonly string[]): Record<string, unknown>[] =>
  lines.flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line);
      return isRecord(value) ? [value] : [];
    } catch {
      return [];
    }
  });

const unique = (values: readonly string[]): string[] => [...new Set(values)];

const readClaudeEvidence = (all: readonly Record<string, unknown>[]): ClientEvidence => {
  const init = all.find((event) => event.type === "system" && event.subtype === "init");
  const result = all.findLast((event) => event.type === "result");
  const answeredBy = all.flatMap((event) => {
    const model = event.type === "assistant" && isRecord(event.message) ? event.message.model : undefined;
    return typeof model === "string" && model !== SYNTHETIC ? [model] : [];
  });
  const usage = result !== undefined && isRecord(result.modelUsage) ? Object.keys(result.modelUsage) : [];
  return {
    ...(typeof init?.claude_code_version === "string" ? { clientVersion: init.claude_code_version } : {}),
    answeredBy: unique(answeredBy),
    usageFor: unique(usage),
    ...(typeof result?.num_turns === "number" ? { turns: result.num_turns } : {}),
    ...(typeof result?.total_cost_usd === "number" ? { costUsd: result.total_cost_usd } : {}),
  };
};

const readCodexEvidence = (all: readonly Record<string, unknown>[]): ClientEvidence => {
  const answeredBy: string[] = [];
  for (const event of all) {
    if (typeof event.model === "string" && event.model.trim() !== "") answeredBy.push(event.model);
    if (isRecord(event.turn) && typeof event.turn.model === "string" && event.turn.model.trim() !== "") {
      answeredBy.push(event.turn.model);
    }
  }
  return { answeredBy: unique(answeredBy), usageFor: [] };
};

const readAntigravityEvidence = (all: readonly Record<string, unknown>[]): ClientEvidence => {
  const answeredBy: string[] = [];
  let clientVersion: string | undefined;
  for (const event of all) {
    if (event.type === "init" && typeof event.version === "string") clientVersion = event.version;
    if (typeof event.model === "string" && event.model.trim() !== "") answeredBy.push(event.model);
  }
  return {
    ...(clientVersion !== undefined ? { clientVersion } : {}),
    answeredBy: unique(answeredBy),
    usageFor: [],
  };
};

const readOpenCodeEvidence = (all: readonly Record<string, unknown>[]): ClientEvidence => {
  const answeredBy: string[] = [];
  let costUsd: number | undefined;
  for (const event of all) {
    if (event.type === "step_finish" && isRecord(event.part)) {
      if (typeof event.part.model === "string" && event.part.model.trim() !== "") {
        answeredBy.push(event.part.model);
      }
      if (typeof event.part.cost === "number") {
        costUsd = (costUsd ?? 0) + event.part.cost;
      }
    }
  }
  return {
    answeredBy: unique(answeredBy),
    usageFor: [],
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
};

export const readClientEvidence = (harness: HarnessId, lines: readonly string[]): ClientEvidence => {
  const all = parseEvents(lines);
  switch (harness) {
    case "claude-code":
      return readClaudeEvidence(all);
    case "codex":
      return readCodexEvidence(all);
    case "antigravity":
      return readAntigravityEvidence(all);
    case "opencode":
      return readOpenCodeEvidence(all);
  }
};

export const checkAnsweringModel = (
  harness: HarnessId,
  lines: readonly string[],
  requestedModelId: string,
): ModelCheck => {
  const { answeredBy, usageFor } = readClientEvidence(harness, lines);
  const named = answeredBy.length > 0 ? answeredBy : usageFor;
  if (named.length === 0) {
    return {
      ok: false,
      failure: "malformed-result",
      detail: `the harness answered but did not report which model answered, so "${requestedModelId}" is not confirmed`,
    };
  }
  const matched =
    answeredBy.length > 0
      ? answeredBy.every((reported) => matchesRequestedModel(requestedModelId, reported))
      : usageFor.some((reported) => matchesRequestedModel(requestedModelId, reported));
  if (!matched) {
    return {
      ok: false,
      failure: "model-mismatch",
      detail: `asked for "${requestedModelId}" but the harness reported ${named.map((m) => `"${m}"`).join(", ")}`,
    };
  }
  return { ok: true, answer: named.join(", ") };
};
