/**
 * Extracts answering-model evidence from live harness JSONL output and
 * verifies that the answering model matches the requested model ID.
 * Silent model substitution by a provider or CLI fails the role.
 */
import type { HarnessId } from "./harness-registry.ts";
import { matchesAnsweringModel } from "./harness-runner.ts";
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

const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const combineProviderAndModel = (providerId: string | undefined, modelId: string | undefined): string | undefined => {
  if (modelId === undefined) return undefined;
  if (providerId === undefined) return modelId;
  const prefix = `${providerId.toLowerCase()}/`;
  return modelId.toLowerCase().startsWith(prefix) ? modelId : `${providerId}/${modelId}`;
};

const extractOpenCodeModelFromRecord = (record: Record<string, unknown>): string | undefined => {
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
  const usageFor: string[] = [];
  let clientVersion: string | undefined;
  let turns = 0;

  for (const event of all) {
    if (event.type === "thread.started") {
      clientVersion ??= asNonEmptyString(event.cli_version) ?? asNonEmptyString(event.codex_version);
    }
    const direct = asNonEmptyString(event.model);
    if (direct !== undefined) answeredBy.push(direct);
    if (isRecord(event.turn)) {
      const turnModel = asNonEmptyString(event.turn.model);
      if (turnModel !== undefined) answeredBy.push(turnModel);
    }
    if (event.type === "item.completed" && isRecord(event.item) && event.item.type === "agent_message") {
      const itemModel = asNonEmptyString(event.item.model);
      if (itemModel !== undefined) answeredBy.push(itemModel);
    }
    if (event.type === "turn.completed") {
      turns += 1;
      const respModel = isRecord(event.response) ? asNonEmptyString(event.response.model) : undefined;
      if (respModel !== undefined) {
        answeredBy.push(respModel);
        usageFor.push(respModel);
      }
      const usageMap = isRecord(event.modelUsage)
        ? event.modelUsage
        : isRecord(event.model_usage)
          ? event.model_usage
          : undefined;
      if (usageMap !== undefined) {
        for (const key of Object.keys(usageMap)) usageFor.push(key);
      }
    } else if (event.type === "response.completed" && isRecord(event.response)) {
      const respModel = asNonEmptyString(event.response.model);
      if (respModel !== undefined) {
        answeredBy.push(respModel);
        usageFor.push(respModel);
      }
    }
  }
  return {
    ...(clientVersion !== undefined ? { clientVersion } : {}),
    answeredBy: unique(answeredBy),
    usageFor: unique(usageFor),
    ...(turns > 0 ? { turns } : {}),
  };
};

const readAntigravityEvidence = (all: readonly Record<string, unknown>[]): ClientEvidence => {
  const answeredBy: string[] = [];
  const usageFor: string[] = [];
  let clientVersion: string | undefined;
  for (const event of all) {
    if (event.type === "init") {
      clientVersion ??= asNonEmptyString(event.cli_version) ?? asNonEmptyString(event.version);
    }
    const direct = asNonEmptyString(event.model);
    if (direct !== undefined) answeredBy.push(direct);
    if (event.type === "assistant" || (event.type === "message" && event.role === "assistant")) {
      const msgModel = isRecord(event.message) ? asNonEmptyString(event.message.model) : undefined;
      if (msgModel !== undefined) answeredBy.push(msgModel);
    }
    if (event.type === "result" && isRecord(event.stats) && isRecord(event.stats.models)) {
      for (const modelId of Object.keys(event.stats.models)) {
        if (modelId.trim() !== "") usageFor.push(modelId);
      }
    }
  }
  return {
    ...(clientVersion !== undefined ? { clientVersion } : {}),
    answeredBy: unique(answeredBy),
    usageFor: unique(usageFor),
  };
};

const readOpenCodeEvidence = (all: readonly Record<string, unknown>[]): ClientEvidence => {
  const answeredBy: string[] = [];
  let costUsd: number | undefined;
  for (const event of all) {
    if (event.type === "step_finish" && isRecord(event.part)) {
      if (typeof event.part.cost === "number") {
        costUsd = (costUsd ?? 0) + event.part.cost;
      }
    }
    const fromPart = isRecord(event.part) ? extractOpenCodeModelFromRecord(event.part) : undefined;
    const fromMessage = isRecord(event.message) ? extractOpenCodeModelFromRecord(event.message) : undefined;
    const fromInfo = isRecord(event.info) ? extractOpenCodeModelFromRecord(event.info) : undefined;
    const fromEvent = extractOpenCodeModelFromRecord(event);
    const model = fromPart ?? fromMessage ?? fromInfo ?? fromEvent;
    if (model !== undefined) answeredBy.push(model);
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
      ? answeredBy.every((reported) => matchesAnsweringModel(requestedModelId, reported))
      : usageFor.some((reported) => matchesAnsweringModel(requestedModelId, reported));
  if (!matched) {
    return {
      ok: false,
      failure: "model-mismatch",
      detail: `asked for "${requestedModelId}" but the harness reported ${named.map((m) => `"${m}"`).join(", ")}`,
    };
  }
  return { ok: true, answer: named.join(", ") };
};
