/**
 * Pure Engineer observability helpers: live progress formatting, lightweight
 * `stream-json` event summarisation across all four harnesses, redacted stage
 * timing/usage summary tables, and deterministic transcript filenames.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import type { HarnessId } from "./harness-registry.ts";
import type { HarnessUsage } from "./harness-runner.ts";
import { isRecord } from "./primitives.ts";
import { redactSecrets, sanitise, stripAnsi } from "./redaction.ts";

export type EngineerStageKind =
  | "image-pull"
  | "preflight"
  | "implement"
  | "check"
  | "review"
  | "fix"
  | "pr-writer";

export type EngineerStageStatus = "ok" | "failed" | "timed-out" | "skipped";

export interface EngineerStageMetric {
  readonly stage: EngineerStageKind;
  readonly label: string;
  readonly status: EngineerStageStatus;
  readonly durationMs: number;
  readonly harness?: HarnessId;
  readonly modelId?: string;
  readonly turns?: number;
  readonly usage?: HarnessUsage;
  readonly detail?: string;
}

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const singleLine = (text: string): string => text.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();

const escapeCommandValue = (text: string): string =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/** Formats milliseconds into a compact elapsed duration string (e.g. `4.2s`, `13m 04s`). */
export const formatElapsedDuration = (ms: number): string => {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  if (safeMs < 60_000) {
    return `${(safeMs / 1_000).toFixed(1)}s`;
  }
  const totalSeconds = Math.round(safeMs / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes)}m ${String(seconds).padStart(2, "0")}s`;
};

/** Formats a collapsible GitHub Actions log group start marker with redacted title. */
export const formatGroupStart = (title: string, secrets: readonly string[] = []): string =>
  `::group::${escapeCommandValue(singleLine(sanitise(title, secrets, 300)))}\n`;

/** Formats a collapsible GitHub Actions log group end marker. */
export const formatGroupEnd = (): string => "::endgroup::\n";

/**
 * Formats one secret-redacted live progress line. Always starts with `[` so
 * untrusted container output can never spoof GitHub Actions `::` commands.
 */
export const formatLiveProgressLine = (
  prefix: string,
  elapsedMs: number,
  message: string,
  secrets: readonly string[],
): string => {
  const safePrefix = singleLine(sanitise(prefix, secrets, 60));
  const safeMessage = singleLine(sanitise(message, secrets, 240));
  return `[${safePrefix} +${formatElapsedDuration(elapsedMs)}] ${safeMessage}\n`;
};

const firstNonEmptyLine = (text: string): string | undefined => {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return undefined;
};

const briefToolArg = (input: unknown): string => {
  if (!isRecord(input)) return "";
  for (const key of ["file_path", "path", "command", "pattern", "query", "url", "description"]) {
    const raw = asString(input[key]);
    if (raw !== undefined && raw.trim() !== "") {
      const compact = singleLine(raw);
      return compact.length > 80 ? ` ${compact.slice(0, 80)}…` : ` ${compact}`;
    }
  }
  return "";
};

const extractClaudeProgress = (event: Record<string, unknown>): string | undefined => {
  const type = asString(event.type);
  if (type === "system" && event.subtype === "init") {
    const model = asString(event.model);
    const version = asString(event.claude_code_version);
    const parts = ["init"];
    if (model !== undefined) parts.push(`model=${model}`);
    if (version !== undefined) parts.push(`claude=${version}`);
    return parts.join(" ");
  }
  if (type === "assistant" && isRecord(event.message) && Array.isArray(event.message.content)) {
    const tools: string[] = [];
    let snippet: string | undefined;
    for (const block of event.message.content) {
      if (!isRecord(block)) continue;
      if (block.type === "tool_use") {
        const name = asString(block.name) ?? "tool";
        tools.push(`${name}${briefToolArg(block.input)}`);
      } else if (block.type === "text" && snippet === undefined) {
        const text = asString(block.text);
        if (text !== undefined) snippet = firstNonEmptyLine(text);
      }
    }
    if (tools.length > 0) return `tool: ${tools.slice(0, 3).join("; ")}`;
    if (snippet !== undefined) return snippet;
    return undefined;
  }
  if (type === "tool_progress") {
    const tool = asString(event.tool_name)?.trim();
    const seconds = asFiniteNumber(event.elapsed_time_seconds);
    if (tool === undefined || tool === "" || seconds === undefined || seconds < 0) return undefined;
    return `${tool} running (${String(Math.round(seconds))}s)`;
  }
  if (type === "result") {
    const subtype = asString(event.subtype) ?? "done";
    const turns = asFiniteNumber(event.num_turns);
    const cost = asFiniteNumber(event.total_cost_usd);
    const parts = [`result: ${subtype}`];
    if (turns !== undefined) parts.push(`turns=${String(turns)}`);
    if (cost !== undefined) parts.push(`cost=$${cost.toFixed(4)}`);
    return parts.join(" ");
  }
  return undefined;
};

const extractCodexProgress = (event: Record<string, unknown>): string | undefined => {
  const type = asString(event.type);
  if (type === "thread.started") return "thread started";
  if (type === "item.completed" && isRecord(event.item)) {
    const itemType = asString(event.item.type);
    if (itemType === "command_execution") {
      const cmd = asString(event.item.command);
      return cmd !== undefined ? `tool: command ${singleLine(cmd)}` : "tool: command";
    }
    if (itemType === "file_change") return "tool: file_change";
    if (itemType === "agent_message") {
      const text = asString(event.item.text);
      return text !== undefined ? firstNonEmptyLine(text) : undefined;
    }
  }
  if (type === "turn.completed") {
    const usage = isRecord(event.usage) ? event.usage : undefined;
    const input = asFiniteNumber(usage?.input_tokens);
    const output = asFiniteNumber(usage?.output_tokens);
    return input !== undefined || output !== undefined
      ? `turn completed (in=${String(input ?? 0)} out=${String(output ?? 0)})`
      : "turn completed";
  }
  if (type === "turn.failed" || type === "error") {
    const err = isRecord(event.error) ? asString(event.error.message) : asString(event.message);
    return `error: ${err ?? type}`;
  }
  return undefined;
};

const extractAntigravityProgress = (event: Record<string, unknown>): string | undefined => {
  const kind = asString(event.event) ?? asString(event.type);
  if (kind === "tool_call") {
    const name = asString(event.name) ?? asString(event.tool) ?? "tool";
    return `tool: ${name}${briefToolArg(event.args ?? event.input)}`;
  }
  if (kind === "assistant" || kind === "message") {
    const content = isRecord(event.message) ? asString(event.message.content) : asString(event.text);
    return content !== undefined ? firstNonEmptyLine(content) : undefined;
  }
  if (kind === "result") return "result: done";
  if (kind === "error") {
    const message = asString(event.message) ?? asString(event.error) ?? "error";
    return `error: ${message}`;
  }
  return undefined;
};

const extractOpenCodeProgress = (event: Record<string, unknown>): string | undefined => {
  const type = asString(event.type);
  const part = isRecord(event.part) ? event.part : undefined;
  if (type === "step_start") return "step started";
  if (type === "tool_use") {
    const tool = asString(part?.tool) ?? asString(event.tool) ?? "tool";
    const state = isRecord(part?.state) ? part.state : undefined;
    return `tool: ${tool}${briefToolArg(state?.input ?? part?.input)}`;
  }
  if (type === "text") {
    const text = asString(part?.text) ?? asString(event.text);
    return text !== undefined ? firstNonEmptyLine(text) : undefined;
  }
  if (type === "step_finish") {
    const cost = asFiniteNumber(part?.cost);
    return cost !== undefined ? `step finished (cost=$${cost.toFixed(4)})` : "step finished";
  }
  if (type === "error") {
    const message = isRecord(event.error) ? asString(event.error.message) : asString(event.message);
    return `error: ${message ?? "error"}`;
  }
  return undefined;
};

/**
 * Extracts a concise, secret-redacted progress message from a single harness
 * NDJSON stream line, or returns `undefined` for lines that add only noise.
 */
export const extractStreamProgress = (
  harness: HarnessId,
  rawLine: string,
  secrets: readonly string[],
): string | undefined => {
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  let raw: string | undefined;
  switch (harness) {
    case "claude-code":
      raw = extractClaudeProgress(parsed);
      break;
    case "codex":
      raw = extractCodexProgress(parsed);
      break;
    case "antigravity":
      raw = extractAntigravityProgress(parsed);
      break;
    case "opencode":
      raw = extractOpenCodeProgress(parsed);
      break;
  }
  if (raw === undefined || raw.trim() === "") return undefined;
  return singleLine(sanitise(raw, secrets, 180));
};

const sanitiseSlug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");

/** Produces a deterministic, chronologically sortable transcript filename for a stage. */
export const transcriptFileName = (stage: EngineerStageKind, sequence: number, suffix?: string): string => {
  const seq = String(Math.max(0, Math.floor(sequence))).padStart(2, "0");
  const ext = stage === "image-pull" || stage === "check" ? "log" : "jsonl";
  const cleanSuffix = suffix !== undefined ? sanitiseSlug(suffix) : "";
  return cleanSuffix === "" ? `${seq}-${stage}.${ext}` : `${seq}-${stage}-${cleanSuffix}.${ext}`;
};

const parseJsonObject = (text: string): Record<string, unknown> | undefined => {
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/** Redacts every decoded key and string value, reporting whether any held a secret. */
const redactDecoded = (value: unknown, secrets: readonly string[]): { readonly value: unknown; readonly changed: boolean } => {
  let changed = false;
  const text = (entry: string): string => {
    const redacted = redactSecrets(entry, secrets);
    // Colour codes alone are not secrets, so they never cause a valid line to be rewritten.
    if (redacted === stripAnsi(entry)) return entry;
    changed = true;
    return redacted;
  };
  const visit = (entry: unknown): unknown => {
    if (typeof entry === "string") return text(entry);
    if (Array.isArray(entry)) return entry.map(visit);
    if (isRecord(entry)) return Object.fromEntries(Object.entries(entry).map(([key, inner]) => [text(key), visit(inner)]));
    return entry;
  };
  return { value: visit(value), changed };
};

/**
 * Formats one container output line for a `.jsonl` transcript. The result is
 * always one secret-redacted JSON object: object lines without secrets are kept
 * byte-for-byte, and anything else (such as harness stderr, or a line whose JSON
 * was broken by redaction) becomes `{"type":"runner.non_json_line","text":"..."}`.
 *
 * Secrets are removed from the raw line before any encoding, both literally and
 * as JSON escapes them. Object lines are then checked again once decoded, because
 * JSON can spell the same secret in ways that no search of the raw line finds.
 */
export const formatJsonlTranscriptLine = (line: string, secrets: readonly string[]): string => {
  const spellings = [...secrets, ...secrets.map((secret) => JSON.stringify(secret).slice(1, -1))];
  const redacted = redactSecrets(line, spellings);
  const object = parseJsonObject(redacted);
  const source = object ?? parseJsonObject(line);
  let text = redacted;
  if (source !== undefined) {
    const decoded = redactDecoded(source, spellings);
    if (object !== undefined && !decoded.changed) return redacted;
    text = redactSecrets(JSON.stringify(decoded.value), spellings);
    if (parseJsonObject(text) !== undefined) return text;
  }
  return JSON.stringify({ type: "runner.non_json_line", text });
};

const formatInt = (value: number): string => value.toLocaleString("en-US");
const formatUsd = (value: number): string => `$${value.toFixed(4)}`;

const safeTableCell = (text: string, secrets: readonly string[]): string =>
  redactSecrets(text, secrets).replaceAll("|", "\\|").replace(/[\r\n]+/g, " ").trim();

/**
 * Renders a secret-redacted Markdown summary table of per-stage durations,
 * turns, token usage (including prompt cache reads and writes), and reported USD cost for Engineer stdout and job summary.
 */
export const renderStageSummaryTable = (
  metrics: readonly EngineerStageMetric[],
  secrets: readonly string[],
): string => {
  if (metrics.length === 0) return "";

  let totalDurationMs = 0;
  let totalTurns = 0;
  let hasTurns = false;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let hasUsage = false;
  let totalCostUsd = 0;
  let costStages = 0;
  let modelStages = 0;

  const rows: string[] = [];
  for (const metric of metrics) {
    totalDurationMs += Math.max(0, metric.durationMs);
    if (metric.turns !== undefined) {
      totalTurns += metric.turns;
      hasTurns = true;
    }
    const isModelStage = metric.harness !== undefined || metric.usage !== undefined;
    if (isModelStage) modelStages += 1;

    if (metric.usage !== undefined) {
      hasUsage = true;
      totalInput += metric.usage.inputTokens;
      totalOutput += metric.usage.outputTokens;
      totalCacheRead += metric.usage.cacheReadInputTokens;
      totalCacheWrite += metric.usage.cacheCreationInputTokens;
      if (metric.usage.reportedCostUsd !== undefined) {
        totalCostUsd += metric.usage.reportedCostUsd;
        costStages += 1;
      }
    }

    const modelCell = metric.modelId === undefined ? "—" : `\`${safeTableCell(metric.modelId, secrets)}\``;
    const turnsCell = metric.turns === undefined ? "—" : formatInt(metric.turns);
    const inputCell = metric.usage === undefined ? "—" : formatInt(metric.usage.inputTokens);
    const outputCell = metric.usage === undefined ? "—" : formatInt(metric.usage.outputTokens);
    const cacheReadCell = metric.usage === undefined ? "—" : formatInt(metric.usage.cacheReadInputTokens);
    const cacheWriteCell = metric.usage === undefined ? "—" : formatInt(metric.usage.cacheCreationInputTokens);
    const costCell =
      metric.usage?.reportedCostUsd === undefined ? "—" : formatUsd(metric.usage.reportedCostUsd);

    rows.push(
      `| ${safeTableCell(metric.label, secrets)} | ${modelCell} | ${metric.status} | ${formatElapsedDuration(metric.durationMs)} | ${turnsCell} | ${inputCell} | ${outputCell} | ${cacheReadCell} | ${cacheWriteCell} | ${costCell} |`,
    );
  }

  const totalCostCell =
    costStages === 0
      ? "—"
      : costStages < modelStages
        ? `**${formatUsd(totalCostUsd)}** (partial)`
        : `**${formatUsd(totalCostUsd)}**`;

  rows.push(
    `| **Total** | — | — | **${formatElapsedDuration(totalDurationMs)}** | ${hasTurns ? `**${formatInt(totalTurns)}**` : "—"} | ${hasUsage ? `**${formatInt(totalInput)}**` : "—"} | ${hasUsage ? `**${formatInt(totalOutput)}**` : "—"} | ${hasUsage ? `**${formatInt(totalCacheRead)}**` : "—"} | ${hasUsage ? `**${formatInt(totalCacheWrite)}**` : "—"} | ${totalCostCell} |`,
  );

  return [
    "### Stage timing & usage",
    "",
    "| Stage | Model | Status | Duration | Turns | Input | Output | Cache Read | Cache Write | Cost (USD) |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows,
    "",
  ].join("\n");
};
