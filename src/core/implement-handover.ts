/**
 * Renders the handover comment posted to an issue tracker when a ticket
 * implementation run blocks. Every free-text value is secret-redacted before
 * truncation and fenced so secrets or `@mentions` never leak as live text.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import type { CheckOutcome } from "./check-outcome.ts";
import type { BlockedRun } from "./delivery-engine.ts";
import type { BlockReason } from "./implement-outcome.ts";
import { resolveLabelVocabulary, type LabelVocabulary } from "./issue-tracker.ts";
import { shortSha } from "./primitives.ts";
import { fenceSafe, sanitise } from "./redaction.ts";
import type { ReviewFinding } from "./review-verdict.ts";

export const describeCheck = (check: CheckOutcome | null): string => {
  if (check === null) return "not run";
  switch (check.status) {
    case "passed":
      return "passed";
    case "failed":
      return "failed";
    case "tampered":
      return `tampered (${String(check.changedFiles.length)} file(s) modified during check)`;
    case "timed-out":
      return "ran past its time limit";
    case "not-run":
      return "not run";
  }
};

export const describePublished = (result: BlockedRun): string => {
  if (result.head === null) return `\`${result.branch}\` was not created`;
  const at = `\`${result.branch}\` at \`${shortSha(result.head)}\``;
  switch (result.published) {
    case "pushed":
      return `${at}, pushed by this run`;
    case "up-to-date":
      return `${at}, already on the remote with no new commits from this run`;
    case "rejected":
      return `${at} on the runner only: the push was refused, so the remote branch still holds what it held before`;
    case "not-attempted":
      return `${at}, left exactly as it was`;
  }
};

/** Formats each block reason with a heading and a fenced, secret-redacted detail block. */
export const renderReasons = (
  reasons: readonly BlockReason[],
  secrets: readonly string[],
  heading: (code: string) => string,
): string[] =>
  reasons.flatMap((reason) => [heading(reason.code), "", "```text", fenceSafe(reason.detail, secrets), "```", ""]);

/** Finding text is shown unfenced, so a zero-width space stops `@name` from notifying anybody. */
const withoutMentions = (text: string): string => text.replace(/@(?=[A-Za-z0-9])/g, "@\u200b");

/** Formats remaining review findings with secret redaction before truncation. */
export const renderRemainingFindings = (
  findings: readonly ReviewFinding[],
  secrets: readonly string[],
): string[] => {
  if (findings.length === 0) return [];
  const items = findings.flatMap((finding) => {
    const loc = finding.line !== undefined && finding.line !== null ? `${finding.file}:${String(finding.line)}` : finding.file;
    const summary = withoutMentions(sanitise(finding.summary, secrets, 500));
    const fix = withoutMentions(sanitise(finding.suggestedFix, secrets, 500));
    return [
      `- **${finding.id}** \`[${finding.axis}]\` (${finding.severity}) \`${loc}\`: ${summary}`,
      `  Suggested fix: ${fix}`,
    ];
  });
  return ["### Remaining review findings", "", ...items, ""];
};

export interface HandoverOptions {
  readonly secrets: readonly string[];
  readonly labels?: LabelVocabulary;
  /** Optional link to the CI run or execution log. */
  readonly runUrl?: string;
  /** Set when applying the blocked stage label failed, asking a human to update it manually. */
  readonly labelError?: string;
}

/** Says the ticket is labelled blocked or, when labelling failed, what a human must change by hand. */
export const renderBlockedNotice = (labels: LabelVocabulary, secrets: readonly string[], labelError?: string): string[] =>
  labelError === undefined
    ? [`The runner stopped and labelled this ticket \`${labels.blocked}\`. It overwrote nothing.`]
    : [
        `The runner stopped. It overwrote nothing. It could **not** label this ticket \`${labels.blocked}\`:`,
        "",
        "```text",
        fenceSafe(labelError, secrets),
        "```",
        "",
        `Add \`${labels.blocked}\` by hand and remove \`${labels.implementing}\` if the ticket still carries it. Until then the queue may treat this ticket as running.`,
      ];

/** Renders the redacted Markdown handover comment for a blocked implementation run. */
export const renderHandover = (result: BlockedRun, options: HandoverOptions): string => {
  const labels = options.labels ?? resolveLabelVocabulary();
  const { secrets, runUrl, labelError } = options;

  const lines = [
    `## Delivery handover: implementation of ${result.displayId} is blocked`,
    "",
    ...renderBlockedNotice(labels, secrets, labelError),
    "",
    "### Why it stopped",
    "",
    ...renderReasons(result.reasons, secrets, (code) => `**${code}**`),
    "### What is preserved",
    "",
    `- Branch: ${describePublished(result)}.`,
    ...(result.recoveryRef === undefined ? [] : [`- Recovery ref: \`${result.recoveryRef}\`.`]),
    ...(result.base === null
      ? []
      : [`- Base: \`${result.base.branch}\` at \`${shortSha(result.base.sha)}\`, recorded in the branch's first commit.`]),
    `- New commits from this run: ${String(result.newCommits)}.`,
    `- Verification check: ${describeCheck(result.check)}.`,
    ...(result.review === undefined
      ? []
      : [`- Review rounds: ${String(result.review.rounds.length)} (${String(result.review.fixCyclesRun)} / ${String(result.review.maxFixCycles)} fix cycle(s)).`]),
    ...(result.checkpoint === undefined
      ? []
      : [
          `- Checkpoint: stage \`${result.checkpoint.stage}\`, run \`${result.checkpoint.runId}\`, attempt ${String(result.checkpoint.attempt)}.`,
        ]),
    "",
    ...renderRemainingFindings(result.remainingFindings ?? result.review?.remainingFindings ?? [], secrets),
    "### What to do next",
    "",
    `Inspect the preserved branch${result.recoveryRef === undefined ? "" : " and recovery ref"} and resolve the blocking reason above.`,
    `When ready to hand the ticket back, remove \`${labels.blocked}\` — the next run will resume the branch if its base has not changed.`,
  ];

  if (runUrl !== undefined && runUrl !== "") lines.push("", `Run: ${runUrl}`);
  return `${lines.join("\n")}\n`;
};
