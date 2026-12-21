/**
 * Renders the GitHub Actions run-page summary and optional warning annotation
 * when Plan & Claim decides not to start a ticket.
 *
 * Every free-text field derived from tickets or queue reasons is secret-redacted
 * before truncation, `@mention`-defused, and `<details>`/`<summary>`-escaped.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import { defuseMentions, escapeDetailsTags } from "./pr-copywriter.ts";
import type { QueuePreview, TicketVerdict } from "./queue-preview.ts";
import { sanitise } from "./redaction.ts";

export interface SkippedPlanClaimInput {
  readonly preview: QueuePreview;
  readonly secrets: readonly string[];
}

export interface SkippedPlanClaimSummary {
  /** Cleaned single-line reason stored in `delivery-plan.json` and logs. */
  readonly skipReason: string;
  /** Markdown written to `$GITHUB_STEP_SUMMARY` so the run page explains why nothing ran. */
  readonly markdown: string;
  /** Present only when a specific ticket was requested and refused; emitted as `::warning::`. */
  readonly warning?: string;
}

const MAX_QUEUE_ROWS = 25;
const MAX_ID_CHARS = 120;
const MAX_TITLE_CHARS = 300;
const MAX_REASON_CHARS = 1_000;
const MAX_CELL_REASON_CHARS = 300;
const DEFAULT_EMPTY_QUEUE_REASON = "No queued ticket can run.";

const cleanInline = (text: string, secrets: readonly string[], maxChars: number): string =>
  escapeDetailsTags(defuseMentions(sanitise(text, secrets, maxChars)))
    .replace(/\s+/g, " ")
    .trim();

const cleanCell = (text: string, secrets: readonly string[], maxChars: number): string =>
  cleanInline(text, secrets, maxChars).replaceAll("|", "\\|");

const formatVerdict = (verdict: TicketVerdict, secrets: readonly string[]): string =>
  verdict.kind === "eligible"
    ? "eligible"
    : `skip (${verdict.code}): ${cleanCell(verdict.reason, secrets, MAX_CELL_REASON_CHARS)}`;

const formatExplicitReason = (
  displayId: string,
  verdict: TicketVerdict,
  rawReason: string,
  secrets: readonly string[],
): string => {
  if (verdict.kind === "skip") {
    const detail = cleanInline(verdict.reason, secrets, MAX_REASON_CHARS);
    if (detail === "") return `${displayId} was requested but cannot run.`;
    const suffix = /[.!?]$/.test(detail) ? "" : ".";
    return `${displayId} was requested but cannot run: ${detail}${suffix}`;
  }
  const reason = cleanInline(rawReason, secrets, MAX_REASON_CHARS);
  return reason === ""
    ? `${displayId} was requested but cannot run.`
    : `${displayId} was requested but cannot run: ${reason}`;
};

const appendEvidenceGaps = (
  lines: string[],
  evidenceGaps: readonly string[],
  secrets: readonly string[],
): void => {
  if (evidenceGaps.length === 0) return;
  lines.push("### Evidence gaps", "");
  for (const gap of evidenceGaps) {
    lines.push(`- ${cleanInline(gap, secrets, MAX_REASON_CHARS)}`);
  }
  lines.push("");
};

/** Describes a skipped Plan & Claim decision for the run summary and annotations. */
export const describeSkippedPlanClaim = ({ preview, secrets }: SkippedPlanClaimInput): SkippedPlanClaimSummary => {
  const rawReason = preview.nextReason.trim();
  const lines = ["## Sandcastle plan & claim", ""];
  let skipReason: string;
  let warning: string | undefined;

  if (preview.explicit !== null) {
    const displayId = cleanInline(preview.explicit.displayId, secrets, MAX_ID_CHARS);
    const title = cleanInline(preview.explicit.title, secrets, MAX_TITLE_CHARS);
    skipReason = formatExplicitReason(displayId, preview.explicit.verdict, rawReason, secrets);
    warning = skipReason;
    const label = title === "" ? displayId : `${displayId} — ${title}`;
    lines.push("No ticket was started.", "", `- **Requested ticket:** ${label}`, `- **Reason:** ${skipReason}`, "");
  } else {
    const baseSkipReason =
      rawReason === "" ? "No eligible ticket in queue." : cleanInline(rawReason, secrets, MAX_REASON_CHARS);
    const missingAppReasons = preview.order
      .filter(
        (entry) =>
          entry.verdict.kind === "skip" &&
          entry.verdict.code === "evidence-missing" &&
          entry.verdict.reason.includes("no review App is configured"),
      )
      .map((entry) =>
        cleanInline(
          `${entry.displayId}: ${entry.verdict.kind === "skip" ? entry.verdict.reason : ""}`,
          secrets,
          MAX_REASON_CHARS,
        ),
      );
    skipReason =
      missingAppReasons.length > 0 ? `${baseSkipReason} ${missingAppReasons.join("; ")}.` : baseSkipReason;
    if (preview.order.length === 0 && (rawReason === "" || rawReason === DEFAULT_EMPTY_QUEUE_REASON)) {
      lines.push("No ticket was started. The queue is empty — no ticket carries a tracked queue or stage label.", "");
    } else if (preview.order.length === 0) {
      lines.push(`No ticket was started. ${baseSkipReason}`, "");
    } else {
      lines.push(`No ticket was started. ${baseSkipReason}`, "", "### Queue", "", "| Ticket | Title | Decision |", "| --- | --- | --- |");
      for (const entry of preview.order.slice(0, MAX_QUEUE_ROWS)) {
        lines.push(
          `| ${cleanCell(entry.displayId, secrets, MAX_ID_CHARS)} | ${cleanCell(entry.title, secrets, MAX_TITLE_CHARS)} | ${formatVerdict(entry.verdict, secrets)} |`,
        );
      }
      const hidden = preview.order.length - MAX_QUEUE_ROWS;
      if (hidden > 0) {
        lines.push("", `… and ${hidden} more ticket(s).`);
      }
      lines.push("");
    }
  }

  appendEvidenceGaps(lines, preview.evidenceGaps, secrets);
  return {
    skipReason,
    markdown: lines.join("\n"),
    ...(warning === undefined ? {} : { warning }),
  };
};
