/**
 * Deterministic PR copywriter, collapsible secret-redacted review-record
 * builder, automatic GitHub issue-closing keyword prohibition, and optional
 * LLM `pr-writer` prompt/parser/sanitiser.
 *
 * Security & correctness invariants:
 * - Zero LLM dependency by default (`generateDeterministicPrCopy`).
 * - Always redacts secrets (longest-first literal + provider patterns) BEFORE
 *   truncating so credentials straddling a size boundary never leak prefixes.
 * - Programmatically neutralises all GitHub automatic issue-closing keywords
 *   (`Closes`, `Fixes`, `Resolves`, etc.) in both title and body so humans
 *   always verify and merge changes into the default branch.
 * - Strictly enforces GitHub's PR body limit (`<= 65,000` chars) with graceful
 *   review-record shrinking or drop-with-warning while keeping `<details>` tags
 *   balanced.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import type { CheckOutcome } from "./check-outcome.ts";
import type { TicketId } from "./dependency-graph.ts";
import type { ReviewDiffContext } from "./git-workspace-port.ts";
import type { PrCopyMode, StructuredOutputMode } from "./harness-registry.ts";
import { describeCheck } from "./implement-handover.ts";
import type { BaseRef } from "./issue-branch.ts";
import { sha256Hex } from "./pinned-skills.ts";
import { isRecord, shortSha } from "./primitives.ts";
import { redactSecrets } from "./redaction.ts";
import type { ApprovedReviewEvidence, ReviewRecord, ReviewRoundRecord } from "./review-verdict.ts";

export const REVIEW_RECORD_SUMMARY = "Pipeline review record";
export const MAX_ROUND_TEXT_CHARS = 4_000;
export const MAX_RECORD_CHARS = 32_000;
export const GITHUB_PR_BODY_LIMIT = 65_000;
export const GITHUB_PR_TITLE_LIMIT = 256;

const MIN_COLLAPSED_RECORD_BUDGET = 512;
const MAX_LISTED_CHANGED_FILES = 60;
const TRUNCATION_NOTE = "… (truncated)";

/**
 * Matches GitHub's official automatic issue-closing keywords followed by an
 * issue number (`#N`), cross-repo ref (`owner/repo#N`), or issue URL, including
 * optional markdown emphasis around the keyword (e.g. `**Closes** #42`).
 */
const CLOSING_KEYWORD_RE =
  /(?:[*_`]{1,3})?\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?:[*_`]{1,3})?(?:\s*:\s*|\s+)((?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+|https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+)\b/gi;

export interface ClosingKeywordMatch {
  readonly match: string;
  readonly keyword: string;
  readonly reference: string;
}

/** Finds any GitHub automatic issue-closing keyword references in `text`. */
export const findClosingKeywords = (text: string): readonly ClosingKeywordMatch[] => {
  const matches: ClosingKeywordMatch[] = [];
  CLOSING_KEYWORD_RE.lastIndex = 0;
  for (const found of text.matchAll(CLOSING_KEYWORD_RE)) {
    const match = found[0];
    const keyword = found[1] ?? "";
    const reference = found[2] ?? "";
    matches.push({ match, keyword, reference });
  }
  return matches;
};

/**
 * Programmatically neutralises GitHub automatic issue-closing keywords so
 * merging a generated PR can never auto-close issues without human verification.
 */
export const neutraliseClosingKeywords = (
  text: string,
): { readonly text: string; readonly neutralised: readonly string[] } => {
  const neutralised: string[] = [];
  let current = text;
  // Loop in case a malformed sequence creates a nested match; bounded to prevent any infinite loop.
  for (let pass = 0; pass < 3; pass += 1) {
    const before = current;
    current = current.replace(CLOSING_KEYWORD_RE, (full, _keyword: string, reference: string) => {
      neutralised.push(full);
      return `Relates to ${reference}`;
    });
    if (current === before) break;
  }
  return { text: current, neutralised };
};

const truncateCleanly = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text;
  if (maxChars <= TRUNCATION_NOTE.length + 1) {
    return text.slice(0, Math.max(0, maxChars));
  }
  const budget = maxChars - TRUNCATION_NOTE.length - 1;
  return `${text.slice(0, budget).trimEnd()} ${TRUNCATION_NOTE}`;
};

/** Redacts secrets BEFORE truncating so secrets straddling the cut never leak prefixes. */
const redactThenTruncate = (text: string, secrets: readonly string[], maxChars: number): string =>
  truncateCleanly(redactSecrets(text, secrets), maxChars);

const fenceSafeText = (text: string, secrets: readonly string[], maxChars: number): string =>
  redactThenTruncate(text, secrets, maxChars).trimEnd().replaceAll("```", "'''");

export interface ReviewRecordBuildInput {
  readonly status: "approved" | "blocked" | "crashed";
  readonly review: ReviewRecord;
  readonly approval?: ApprovedReviewEvidence;
  readonly outcome?: string;
  readonly secrets?: readonly string[];
  readonly maxRoundTextChars?: number;
  readonly maxRecordChars?: number;
}

const statusLabel = (status: ReviewRecordBuildInput["status"]): string => {
  if (status === "approved") return "Approved";
  if (status === "blocked") return "Blocked";
  return "Crashed";
};

const formatRoundFindings = (round: ReviewRoundRecord): string => {
  const findings = round.verdict?.findings ?? [];
  if (findings.length === 0) return "(no new findings)";
  return findings
    .map((f) => {
      const loc = f.line !== undefined && f.line !== null ? `${f.file}:${String(f.line)}` : f.file;
      return [
        `- **${f.id}** \`[${f.axis}]\` (${f.severity}) \`${loc}\`: ${f.summary}`,
        `  - Evidence: ${f.evidence}`,
        `  - Suggested fix: ${f.suggestedFix}`,
      ].join("\n");
    })
    .join("\n");
};

const formatPriorFindings = (round: ReviewRoundRecord): string => {
  const prior = round.verdict?.priorFindings ?? [];
  return prior
    .map((item) => {
      const evidence = item.evidence.trim() !== "" ? ` — ${item.evidence.trim()}` : "";
      const note = item.note !== undefined && item.note.trim() !== "" ? ` _(${item.note.trim()})_` : "";
      return `- **${item.id}** — **${item.status}**${evidence}${note}`;
    })
    .join("\n");
};

const formatAccountingIssues = (round: ReviewRoundRecord): string =>
  round.accountingIssues.map((issue) => `- \`${issue.code}\` (**${issue.findingId}**): ${issue.detail}`).join("\n");

const renderRoundBlock = (
  round: ReviewRoundRecord,
  secrets: readonly string[],
  maxRoundTextChars: number,
): string => {
  const lines: string[] = [
    `### Round ${String(round.round)} — ${round.stage}`,
    "",
    `- Reviewer: \`${round.reviewerHarness}\` / \`${round.reviewerModelId}\` (base \`${shortSha(round.baseSha)}\`, head \`${shortSha(round.headSha)}\`${round.parseAttempts > 1 ? `, parse attempts: ${String(round.parseAttempts)}` : ""})`,
  ];

  if (round.verdict === null) {
    lines.push("", "No parseable verdict was produced.");
  } else {
    lines.push("", `**Verdict:** ${round.verdict.approved ? "approved" : "changes required"}`);
    if (round.verdict.summary.trim() !== "") {
      lines.push("", "**Summary**", "", redactThenTruncate(round.verdict.summary.trim(), secrets, maxRoundTextChars));
    }
    lines.push("", "**Findings**", "", redactThenTruncate(formatRoundFindings(round), secrets, maxRoundTextChars));
    if (round.verdict.priorFindings.length > 0) {
      lines.push(
        "",
        "**Earlier findings**",
        "",
        redactThenTruncate(formatPriorFindings(round), secrets, maxRoundTextChars),
      );
    }
    if (round.accountingIssues.length > 0) {
      lines.push(
        "",
        "**Accounting issues**",
        "",
        redactThenTruncate(formatAccountingIssues(round), secrets, maxRoundTextChars),
      );
    }
  }

  if (round.fixCycle !== undefined) {
    const fix = round.fixCycle;
    const addressed = fix.addressedFindingIds.length > 0 ? fix.addressedFindingIds.join(", ") : "(none parsed)";
    const response = fix.fixResponse.trim();
    lines.push(
      "",
      `**Fix cycle ${String(fix.cycle)}** (\`${fix.fixerHarness}\` / \`${fix.fixerModelId}\`, check: ${describeCheck(fix.check)}, commits: ${String(fix.newCommits)}, addressed: ${addressed})`,
      "",
      response === "" ? "(no fix response)" : redactThenTruncate(response, secrets, maxRoundTextChars),
    );
  }

  return lines.join("\n");
};

/**
 * Builds the plain Markdown review record from actual parsed review verdicts
 * and fix cycles. Secrets are redacted before every per-round truncation AND
 * again across the full assembled record before final capping.
 */
export const buildReviewRecord = (input: ReviewRecordBuildInput): string => {
  const secrets = input.secrets ?? [];
  const maxRoundTextChars = input.maxRoundTextChars ?? MAX_ROUND_TEXT_CHARS;
  const maxRecordChars = input.maxRecordChars ?? MAX_RECORD_CHARS;

  const outcomeSuffix =
    input.outcome !== undefined && input.outcome.trim() !== ""
      ? input.outcome.trim()
      : `${String(input.review.fixCyclesRun)} fix cycle(s), ${String(input.review.rounds.length)} review round(s)`;

  const headerLines = [`**Outcome:** ${statusLabel(input.status)} — ${outcomeSuffix}`];
  if (input.approval !== undefined) {
    headerLines.push(
      `- Approved commit: \`${shortSha(input.approval.headSha)}\` on base \`${input.approval.baseBranch}\` (\`${shortSha(input.approval.baseSha)}\`)`,
      `- Implementer: \`${input.approval.implementerHarness}\` / \`${input.approval.implementerModelId}\``,
      `- Independent reviewer: \`${input.approval.reviewerHarness}\` / \`${input.approval.reviewerModelId}\` (distinct model verified: ${input.approval.distinctReviewerVerified ? "yes" : "no"})`,
    );
  }

  const rounds =
    input.review.rounds.length > 0
      ? input.review.rounds.map((round) => renderRoundBlock(round, secrets, maxRoundTextChars))
      : ["No review rounds ran."];

  const assembled = [headerLines.join("\n"), "", ...rounds.flatMap((block) => [block, ""])].join("\n").trimEnd();
  // Defense-in-depth second redaction pass BEFORE closing-keyword neutralisation & final truncation.
  const redacted = redactSecrets(assembled, secrets);
  const safe = neutraliseClosingKeywords(redacted).text;
  return truncateCleanly(safe, maxRecordChars);
};

const COLLAPSED_WRAPPER_OPEN = `<details>\n<summary>${REVIEW_RECORD_SUMMARY}</summary>\n\n`;
const COLLAPSED_WRAPPER_CLOSE = "\n\n</details>";
const COLLAPSED_WRAPPER_OVERHEAD = COLLAPSED_WRAPPER_OPEN.length + COLLAPSED_WRAPPER_CLOSE.length;

/** Wraps the redacted, bounded review record in a collapsible `<details>` block. */
export const toCollapsedReviewRecord = (input: ReviewRecordBuildInput): string =>
  `${COLLAPSED_WRAPPER_OPEN}${buildReviewRecord(input)}${COLLAPSED_WRAPPER_CLOSE}`;

export interface PrCopyTicketInfo {
  readonly id: TicketId;
  readonly displayId: string;
  readonly title: string;
  readonly body: string;
  readonly url?: string | null;
  readonly parent?: { readonly displayId: string; readonly title: string } | null;
}

export interface DeterministicPrCopyInput {
  readonly ticket: PrCopyTicketInfo;
  readonly branch: string;
  readonly base: BaseRef;
  readonly headSha: string;
  readonly newCommits: number;
  readonly diff: ReviewDiffContext;
  readonly checkCommand: string;
  readonly check: CheckOutcome;
  readonly review: ReviewRecord;
  readonly approval: ApprovedReviewEvidence;
  readonly secrets?: readonly string[];
  readonly runUrl?: string;
  readonly maxBodyChars?: number;
}

export interface GeneratedPrCopy {
  readonly title: string;
  readonly body: string;
  readonly mode: PrCopyMode;
  readonly reviewRecordIncluded: boolean;
  readonly neutralisedClosingKeywords: readonly string[];
  readonly warnings: readonly string[];
  readonly bodyDigest: string;
}

const sanitiseTitle = (
  rawTitle: string,
  displayId: string,
  secrets: readonly string[],
): { readonly title: string; readonly neutralised: readonly string[] } => {
  const singleLine = rawTitle.replace(/\s+/g, " ").trim();
  const redacted = redactSecrets(singleLine, secrets);
  const { text: neutralisedText, neutralised } = neutraliseClosingKeywords(redacted);
  const suffix = ` (${displayId})`;
  const withRef =
    neutralisedText === ""
      ? `Deliver ${displayId}`
      : neutralisedText.endsWith(suffix) || neutralisedText.includes(`(${displayId})`)
        ? neutralisedText
        : `${neutralisedText}${suffix}`;

  if (withRef.length <= GITHUB_PR_TITLE_LIMIT) {
    return { title: withRef, neutralised };
  }
  const available = Math.max(1, GITHUB_PR_TITLE_LIMIT - suffix.length - 1);
  const trimmed = `${neutralisedText.slice(0, available).trimEnd()}…${suffix}`;
  return { title: trimmed.slice(0, GITHUB_PR_TITLE_LIMIT), neutralised };
};

const assembleFinalPrCopy = (
  rawTitle: string,
  rawMainBody: string,
  mode: PrCopyMode,
  context: DeterministicPrCopyInput,
  initialWarnings: readonly string[] = [],
): GeneratedPrCopy => {
  const secrets = context.secrets ?? [];
  const maxBodyChars = Math.min(context.maxBodyChars ?? GITHUB_PR_BODY_LIMIT, GITHUB_PR_BODY_LIMIT);
  const warnings: string[] = [...initialWarnings];

  const titleResult = sanitiseTitle(rawTitle, context.ticket.displayId, secrets);

  // Redact secrets BEFORE any closing-keyword neutralisation or truncation on the main body.
  const redactedMain = redactSecrets(rawMainBody.trim(), secrets);
  const mainNeutral = neutraliseClosingKeywords(redactedMain);
  const allNeutralised: string[] = [...titleResult.neutralised, ...mainNeutral.neutralised];

  // Also track any closing keywords inside raw review record text before neutralising.
  const rawRecordCheck = buildReviewRecord({
    status: "approved",
    review: context.review,
    approval: context.approval,
    secrets,
  });
  const collapsedFull = `${COLLAPSED_WRAPPER_OPEN}${rawRecordCheck}${COLLAPSED_WRAPPER_CLOSE}`;

  // Capture any closing keywords present in raw round texts for audit transparency.
  for (const round of context.review.rounds) {
    if (round.verdict !== null) {
      for (const m of findClosingKeywords(round.verdict.summary)) allNeutralised.push(m.match);
      for (const f of round.verdict.findings) {
        for (const m of findClosingKeywords(`${f.summary} ${f.evidence} ${f.suggestedFix}`)) {
          allNeutralised.push(m.match);
        }
      }
    }
    if (round.fixCycle !== undefined) {
      for (const m of findClosingKeywords(round.fixCycle.fixResponse)) allNeutralised.push(m.match);
    }
  }

  let body: string;
  let reviewRecordIncluded = true;

  const combined = `${mainNeutral.text}\n\n${collapsedFull}`;
  if (combined.length <= maxBodyChars) {
    body = combined;
  } else {
    // Try shrinking the review record first so we preserve auditability inside `<details>...</details>`.
    const remainingForCollapsed = maxBodyChars - mainNeutral.text.length - 2;
    if (remainingForCollapsed >= MIN_COLLAPSED_RECORD_BUDGET) {
      const innerBudget = Math.max(128, remainingForCollapsed - COLLAPSED_WRAPPER_OVERHEAD);
      const shrunkCollapsed = toCollapsedReviewRecord({
        status: "approved",
        review: context.review,
        approval: context.approval,
        secrets,
        maxRecordChars: innerBudget,
      });
      body = `${mainNeutral.text}\n\n${shrunkCollapsed}`;
      warnings.push("Truncated collapsible review record to stay within GitHub's PR body size limit.");
    } else {
      // Main body alone leaves insufficient room for the review record -> drop record cleanly with warning.
      reviewRecordIncluded = false;
      warnings.push("Omitted collapsible review record to stay within GitHub's PR body size limit.");
      const omissionNotice = "\n\n_Note: Pipeline review record omitted to stay within GitHub's PR body size limit._";
      if (mainNeutral.text.length + omissionNotice.length <= maxBodyChars) {
        body = `${mainNeutral.text}${omissionNotice}`;
      } else {
        body = truncateCleanly(mainNeutral.text, maxBodyChars);
      }
    }
  }

  // Final defense-in-depth guarantee: zero secrets, zero closing keywords, strict size bound.
  const finalBodyRedacted = redactSecrets(body, secrets);
  const finalBodyNeutral = neutraliseClosingKeywords(finalBodyRedacted);
  for (const item of finalBodyNeutral.neutralised) allNeutralised.push(item);
  const finalBody =
    finalBodyNeutral.text.length <= maxBodyChars
      ? finalBodyNeutral.text
      : truncateCleanly(finalBodyNeutral.text, maxBodyChars);

  return {
    title: titleResult.title,
    body: finalBody,
    mode,
    reviewRecordIncluded,
    neutralisedClosingKeywords: [...new Set(allNeutralised)],
    warnings,
    bodyDigest: sha256Hex(finalBody),
  };
};

/**
 * Generates a deterministic PR title and body from validated diff stats, ticket
 * metadata, executed verification check output, and the collapsible,
 * secret-redacted review record — requiring zero LLM calls or credentials.
 */
export const generateDeterministicPrCopy = (input: DeterministicPrCopyInput): GeneratedPrCopy => {
  const secrets = input.secrets ?? [];
  const ticketRef =
    input.ticket.url !== undefined && input.ticket.url !== null && input.ticket.url.trim() !== ""
      ? `Ref: [${input.ticket.displayId}](${input.ticket.url.trim()})`
      : `Ref: ${input.ticket.displayId}`;

  const changedCount = input.diff.changedFiles.length;
  const listedFiles = input.diff.changedFiles.slice(0, MAX_LISTED_CHANGED_FILES);
  const remainingFiles = changedCount - listedFiles.length;
  const diffStatSafe = fenceSafeText(input.diff.diffStat.trim() || "(diff stat unavailable)", secrets, 8_000);

  const lines: string[] = [
    ticketRef,
    ...(input.ticket.parent !== undefined && input.ticket.parent !== null
      ? [`Parent specification: ${input.ticket.parent.displayId} — ${redactSecrets(input.ticket.parent.title, secrets)}`]
      : []),
    "",
    "## Summary",
    "",
    `Implements ${input.ticket.displayId} (${redactSecrets(input.ticket.title, secrets)}) on branch \`${input.branch}\` targeting \`${input.base.branch}\` (\`${shortSha(input.base.sha)}\`).`,
    "",
    `- Head commit: \`${shortSha(input.headSha)}\` (${String(input.newCommits)} commit(s) ahead of base)`,
    `- Files changed: ${String(changedCount)}`,
    "",
    "## Changes",
    "",
    ...(listedFiles.length > 0
      ? [
          ...listedFiles.map((file) => `- \`${file}\``),
          ...(remainingFiles > 0 ? [`- … and ${String(remainingFiles)} more file(s)`] : []),
          "",
        ]
      : ["- (no changed files listed)", ""]),
    "```text",
    diffStatSafe,
    "```",
    "",
    "## Verification",
    "",
    `- Check command: \`${redactSecrets(input.checkCommand, secrets)}\` — **${describeCheck(input.check)}**`,
    `- Independent review: approved on round ${String(input.approval.approvedRound)} after ${String(input.review.fixCyclesRun)} fix cycle(s) by \`${input.approval.reviewerHarness}\` / \`${input.approval.reviewerModelId}\` (distinct model verified: ${input.approval.distinctReviewerVerified ? "yes" : "no"})`,
    `- Reviewed base commit: \`${input.base.branch}\` @ \`${input.base.sha}\``,
    `- Reviewed head commit: \`${input.headSha}\``,
    ...(input.runUrl !== undefined && input.runUrl !== "" ? [`- Pipeline run: ${input.runUrl}`] : []),
    "",
    "## Review & Merge Policy",
    "",
    "Human verification and manual merge are required. Automatic issue-closing keywords are prohibited and auto-merge is disabled by default.",
  ];

  return assembleFinalPrCopy(input.ticket.title, lines.join("\n"), "deterministic", input);
};

/**
 * Native JSON Schema for optional LLM `pr-writer` harnesses supporting
 * `native-json-schema`.
 */
export const PR_COPY_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "body"],
  properties: {
    title: { type: "string", minLength: 1 },
    body: { type: "string", minLength: 1 },
  },
} as const satisfies Readonly<Record<string, unknown>>;

const defusePrWriterData = (text: string): string =>
  text.replace(/<(\/?(?:ticket-|pr-title|pr-body|diff-stat|verdict|promise|factory-blocked))/gi, "&lt;$1");

export interface PrWriterPromptInput extends DeterministicPrCopyInput {
  readonly structuredOutputMode: StructuredOutputMode;
}

/** Builds a read-only prompt for the optional LLM `pr-writer` role. */
export const buildPrWriterPrompt = (input: PrWriterPromptInput): string => {
  const secrets = input.secrets ?? [];
  const safeTitle = defusePrWriterData(redactSecrets(input.ticket.title, secrets));
  const safeBody = defusePrWriterData(redactThenTruncate(input.ticket.body, secrets, 16_000));
  const safeDiffStat = defusePrWriterData(redactThenTruncate(input.diff.diffStat, secrets, 8_000));
  const safeFiles = input.diff.changedFiles.slice(0, MAX_LISTED_CHANGED_FILES).join("\n");

  const outputInstructions =
    input.structuredOutputMode === "native-json-schema"
      ? 'Respond with a JSON object matching the schema `{ "title": string, "body": string }`.'
      : [
          "End your final message with exactly these two XML blocks:",
          "",
          `<pr-title>concise imperative summary ending with (${input.ticket.displayId})</pr-title>`,
          "",
          "<pr-body>",
          "## Summary",
          "<2-4 sentences explaining what changed and why>",
          "",
          "## Changes",
          "<concise bullet list of meaningful changes>",
          "",
          "## Manual verification",
          "<concise verification steps for a human reviewer>",
          "</pr-body>",
        ].join("\n");

  return [
    `# Write pull request copy for ${input.ticket.displayId} (branch ${input.branch})`,
    "",
    "You are the read-only PR copywriter. Implementation, verification, and independent review are already approved.",
    "Write only the pull request title and description — do NOT modify, create, or commit any files, do NOT run tests or checks, and do NOT call external APIs.",
    "",
    "## Ticket",
    "",
    `<ticket-title>${safeTitle}</ticket-title>`,
    `<ticket-body>\n${safeBody}\n</ticket-body>`,
    ...(input.ticket.parent !== undefined && input.ticket.parent !== null
      ? [`Parent specification (background only): ${input.ticket.parent.displayId} — ${defusePrWriterData(redactSecrets(input.ticket.parent.title, secrets))}`]
      : []),
    "",
    "## Verified diff & checks",
    "",
    `- Base: ${input.base.branch} @ ${shortSha(input.base.sha)}`,
    `- Head: ${shortSha(input.headSha)} (${String(input.newCommits)} commit(s))`,
    `- Verification check (\`${redactSecrets(input.checkCommand, secrets)}\`): ${describeCheck(input.check)}`,
    `- Independent review: approved on round ${String(input.approval.approvedRound)} (${String(input.review.fixCyclesRun)} fix cycle(s))`,
    "",
    "<diff-stat>",
    safeDiffStat,
    "</diff-stat>",
    "",
    "Changed files:",
    safeFiles || "(none)",
    "",
    "## Rules",
    "",
    "- Never use GitHub automatic issue-closing keywords (Closes, Fixes, Resolves + #N or issue URL) anywhere in the title or body.",
    `- Reference the ticket neutrally as \`Ref: ${input.ticket.displayId}\`.`,
    "- Do not write a Pipeline review record section — the runner appends the verified collapsible record automatically.",
    "- Never include secrets, tokens, or credentials.",
    "- Do not edit files, create commits, or run commands that modify the checkout.",
    "",
    "## Output format",
    "",
    outputInstructions,
  ].join("\n");
};

export type ParsePrWriterResult =
  | { readonly ok: true; readonly title: string; readonly body: string }
  | { readonly ok: false; readonly reason: string };

/** Parses PR title & body from either native structured JSON or `<pr-title>` / `<pr-body>` tags. */
export const parsePrWriterOutput = (input: {
  readonly structuredOutput?: unknown;
  readonly text?: string;
}): ParsePrWriterResult => {
  if (input.structuredOutput !== undefined) {
    if (!isRecord(input.structuredOutput)) {
      return { ok: false, reason: "pr-writer structured output must be a JSON object" };
    }
    const title = typeof input.structuredOutput.title === "string" ? input.structuredOutput.title.trim() : "";
    const body = typeof input.structuredOutput.body === "string" ? input.structuredOutput.body.trim() : "";
    if (title === "" || body === "") {
      return { ok: false, reason: "pr-writer structured output requires non-empty title and body strings" };
    }
    return { ok: true, title, body };
  }

  const text = (input.text ?? "").trim();
  if (text === "") {
    return { ok: false, reason: "pr-writer produced empty output" };
  }

  // 1. Prefer the LAST <pr-title>...</pr-title> and <pr-body>...</pr-body> blocks.
  const titleMatches = [...text.matchAll(/<pr-title>([\s\S]*?)<\/pr-title>/gi)];
  const bodyMatches = [...text.matchAll(/<pr-body>([\s\S]*?)<\/pr-body>/gi)];
  const lastTitle = titleMatches.at(-1)?.[1]?.trim();
  const lastBody = bodyMatches.at(-1)?.[1]?.trim();
  if (lastTitle !== undefined && lastBody !== undefined) {
    if (lastTitle === "" || lastBody === "") {
      return { ok: false, reason: "pr-writer emitted empty <pr-title> or <pr-body>" };
    }
    return { ok: true, title: lastTitle, body: lastBody };
  }

  // 2. Direct JSON object fallback.
  if (text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      return parsePrWriterOutput({ structuredOutput: parsed });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: `pr-writer emitted invalid JSON: ${msg}` };
    }
  }

  // 3. Last fenced ```json ... ``` block.
  const fencedMatches = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  const lastFenced = fencedMatches.at(-1)?.[1]?.trim();
  if (lastFenced !== undefined && lastFenced.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(lastFenced);
      return parsePrWriterOutput({ structuredOutput: parsed });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: `pr-writer emitted invalid JSON in fenced block: ${msg}` };
    }
  }

  return { ok: false, reason: "pr-writer output contained no <pr-title>/<pr-body> blocks or JSON object" };
};

/**
 * Validates and sanitises optional LLM `pr-writer` output through the exact
 * same secret-redaction, closing-keyword prohibition, collapsible review record
 * attachment, and 65,000-char size-cap rules as deterministic PR generation.
 */
export const finalizeLlmPrCopy = (
  llm: { readonly title: string; readonly body: string },
  context: DeterministicPrCopyInput,
  warnings: readonly string[] = [],
): GeneratedPrCopy => {
  const refLine =
    context.ticket.url !== undefined && context.ticket.url !== null && context.ticket.url.trim() !== ""
      ? `Ref: [${context.ticket.displayId}](${context.ticket.url.trim()})`
      : `Ref: ${context.ticket.displayId}`;
  const trimmedBody = llm.body.trim();
  const bodyWithRef = trimmedBody.includes(context.ticket.displayId) ? trimmedBody : `${refLine}\n\n${trimmedBody}`;
  return assembleFinalPrCopy(llm.title, bodyWithRef, "llm", context, warnings);
};
