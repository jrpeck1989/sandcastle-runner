/**
 * Structured review verdict schema, fail-closed parsing, strict ID-based
 * finding accounting, review record types, and base/head-bound approval
 * validation.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import type { CheckOutcome } from "./check-outcome.ts";
import type { TicketId } from "./dependency-graph.ts";
import type { HarnessId } from "./harness-registry.ts";
import { isPositiveInteger, isRecord, shortSha } from "./primitives.ts";

export const REVIEW_AXES = [
  "spec",
  "correctness",
  "tests",
  "safety",
  "conventions",
  "documentation",
] as const;
export type ReviewAxis = (typeof REVIEW_AXES)[number];

export const FINDING_SEVERITIES = ["blocking", "major", "minor"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const PRIOR_FINDING_STATUSES = ["fixed", "withdrawn", "still-open"] as const;
export type PriorFindingStatus = (typeof PRIOR_FINDING_STATUSES)[number];

export const REVIEW_VERDICTS = ["approve", "request-changes"] as const;
export type ReviewVerdictDecision = (typeof REVIEW_VERDICTS)[number];

export const FINDING_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface ReviewFinding {
  readonly id: string;
  readonly axis: ReviewAxis;
  readonly severity: FindingSeverity;
  readonly file: string;
  readonly line?: number | null;
  readonly locations?: readonly string[];
  readonly summary: string;
  readonly evidence: string;
  readonly suggestedFix: string;
}

export interface PriorFindingDisposition {
  readonly id: string;
  readonly status: PriorFindingStatus;
  readonly evidence: string;
  readonly note?: string;
}

export const FINDING_ACCOUNTING_ISSUE_CODES = [
  "missing-prior-id",
  "duplicate-prior-id",
  "unknown-prior-id",
  "missing-evidence",
  "unknown-status",
  "duplicate-finding-id",
  "colliding-finding-id",
] as const;
export type FindingAccountingIssueCode = (typeof FINDING_ACCOUNTING_ISSUE_CODES)[number];

export interface FindingAccountingIssue {
  readonly code: FindingAccountingIssueCode;
  readonly findingId: string;
  readonly detail: string;
}

export interface ParsedReviewVerdict {
  readonly verdict: ReviewVerdictDecision;
  readonly approved: boolean;
  readonly summary: string;
  readonly findings: readonly ReviewFinding[];
  readonly priorFindings: readonly PriorFindingDisposition[];
  readonly parseIssues: readonly FindingAccountingIssue[];
}

export type ParseReviewVerdictResult =
  | { readonly ok: true; readonly verdict: ParsedReviewVerdict }
  | { readonly ok: false; readonly reason: string };

export interface ReconciledReviewVerdict {
  readonly verdict: ReviewVerdictDecision;
  readonly approved: boolean;
  readonly summary: string;
  readonly findings: readonly ReviewFinding[];
  readonly priorFindings: readonly PriorFindingDisposition[];
  readonly outstandingFindings: readonly ReviewFinding[];
  readonly accountingIssues: readonly FindingAccountingIssue[];
}

export interface FixCycleRecord {
  readonly cycle: number;
  readonly fixerHarness: HarnessId;
  readonly fixerModelId: string;
  readonly addressedFindingIds: readonly string[];
  readonly fixResponse: string;
  readonly headShaBefore: string;
  readonly headShaAfter: string;
  readonly newCommits: number;
  readonly check: CheckOutcome;
}

export interface ReviewRoundRecord {
  readonly round: number;
  readonly stage: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly reviewerHarness: HarnessId;
  readonly reviewerModelId: string;
  readonly parseAttempts: number;
  readonly verdict: ReconciledReviewVerdict | null;
  readonly accountingIssues: readonly FindingAccountingIssue[];
  readonly outstandingCount: number;
  readonly fixCycle?: FixCycleRecord;
}

export interface ReviewRecord {
  readonly status: "approved" | "changes-requested" | "blocked";
  readonly fixCyclesRun: number;
  readonly maxFixCycles: number;
  readonly maxReviewParseRetries: number;
  readonly rounds: readonly ReviewRoundRecord[];
  readonly remainingFindings: readonly ReviewFinding[];
}

export interface ApprovedReviewEvidence {
  readonly repositoryId: string;
  readonly ticketId: TicketId;
  readonly branch: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly policyDigest: string;
  readonly reviewerHarness: HarnessId;
  readonly reviewerModelId: string;
  readonly reviewerUnderlyingModel: string;
  readonly implementerHarness: HarnessId;
  readonly implementerModelId: string;
  readonly implementerUnderlyingModel: string;
  readonly distinctReviewerVerified: boolean;
  readonly approvedRound: number;
  readonly fixCyclesRun: number;
  readonly approvedAt: string;
}

/**
 * Native JSON Schema enforced across Claude Code (`--json-schema`), Codex
 * (`--output-schema`), and Antigravity (`--json-schema`), and mirrored in
 * `<verdict>{...}</verdict>` instructions for tagged-JSON harnesses.
 */
export const REVIEW_VERDICT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "summary", "findings", "priorFindings"],
  properties: {
    verdict: {
      type: "string",
      enum: [...REVIEW_VERDICTS],
    },
    summary: {
      type: "string",
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "axis", "severity", "file", "line", "summary", "evidence", "suggestedFix"],
        properties: {
          id: { type: "string", minLength: 1 },
          axis: { type: "string", enum: [...REVIEW_AXES] },
          severity: { type: "string", enum: [...FINDING_SEVERITIES] },
          file: { type: "string", minLength: 1 },
          line: { type: ["integer", "null"] },
          summary: { type: "string", minLength: 1 },
          evidence: { type: "string", minLength: 1 },
          suggestedFix: { type: "string", minLength: 1 },
        },
      },
    },
    priorFindings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "status", "evidence"],
        properties: {
          id: { type: "string", minLength: 1 },
          status: { type: "string", enum: [...PRIOR_FINDING_STATUSES] },
          evidence: { type: "string" },
        },
      },
    },
  },
} as const satisfies Readonly<Record<string, unknown>>;

const nonEmptyTrimmed = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const isReviewAxis = (value: unknown): value is ReviewAxis =>
  typeof value === "string" && (REVIEW_AXES as readonly string[]).includes(value);

const isFindingSeverity = (value: unknown): value is FindingSeverity =>
  typeof value === "string" && (FINDING_SEVERITIES as readonly string[]).includes(value);

const normaliseAxis = (value: unknown): ReviewAxis | undefined => {
  if (typeof value !== "string") return undefined;
  const lowered = value.trim().toLowerCase();
  return isReviewAxis(lowered) ? lowered : undefined;
};

const normaliseSeverity = (value: unknown): FindingSeverity | undefined => {
  if (typeof value !== "string") return undefined;
  const lowered = value.trim().toLowerCase();
  return isFindingSeverity(lowered) ? lowered : undefined;
};

const extractJsonCandidate = (text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string } => {
  const trimmed = text.trim();
  if (trimmed === "") {
    return { ok: false, reason: "reviewer produced empty output" };
  }

  // 1. Prefer the LAST <verdict>...</verdict> block so earlier examples/narration never hijack parsing.
  const verdictMatches = [...trimmed.matchAll(/<verdict>([\s\S]*?)<\/verdict>/gi)];
  const lastVerdict = verdictMatches.at(-1)?.[1]?.trim();
  if (lastVerdict !== undefined) {
    try {
      return { ok: true, value: JSON.parse(lastVerdict) };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: `invalid JSON inside <verdict> block: ${msg}` };
    }
  }

  // 2. Direct JSON object.
  if (trimmed.startsWith("{")) {
    try {
      return { ok: true, value: JSON.parse(trimmed) };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: `invalid JSON review verdict: ${msg}` };
    }
  }

  // 3. Last fenced ```json ... ``` block.
  const fencedMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  const lastFenced = fencedMatches.at(-1)?.[1]?.trim();
  if (lastFenced !== undefined && lastFenced.startsWith("{")) {
    try {
      return { ok: true, value: JSON.parse(lastFenced) };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: `invalid JSON inside fenced block: ${msg}` };
    }
  }

  return { ok: false, reason: "reviewer output contained no structured JSON or <verdict> block" };
};

export interface ParseReviewVerdictInput {
  readonly structuredOutput?: unknown;
  readonly text?: string;
}

const parseFindingEntry = (
  raw: unknown,
  index: number,
): { readonly ok: true; readonly finding: ReviewFinding } | { readonly ok: false; readonly reason: string } => {
  if (!isRecord(raw)) {
    return { ok: false, reason: `findings[${String(index)}] must be an object` };
  }
  const id = nonEmptyTrimmed(raw.id);
  if (id === undefined || !FINDING_ID_PATTERN.test(id)) {
    return {
      ok: false,
      reason: `findings[${String(index)}].id must be a non-empty stable identifier matching ${FINDING_ID_PATTERN.source}`,
    };
  }
  const axis = normaliseAxis(raw.axis);
  if (axis === undefined) {
    return { ok: false, reason: `findings[${String(index)}].axis must be one of: ${REVIEW_AXES.join(", ")}` };
  }
  const severity = normaliseSeverity(raw.severity);
  if (severity === undefined) {
    return {
      ok: false,
      reason: `findings[${String(index)}].severity must be one of: ${FINDING_SEVERITIES.join(", ")}`,
    };
  }
  const file = nonEmptyTrimmed(raw.file);
  if (file === undefined) {
    return { ok: false, reason: `findings[${String(index)}].file must be a non-empty path` };
  }

  let line: number | null | undefined;
  if (raw.line !== undefined && raw.line !== null) {
    if (!isPositiveInteger(raw.line)) {
      return { ok: false, reason: `findings[${String(index)}].line must be a positive integer or null` };
    }
    line = raw.line;
  } else if (raw.line === null) {
    line = null;
  }

  let locations: string[] | undefined;
  if (raw.locations !== undefined) {
    if (!Array.isArray(raw.locations) || !raw.locations.every((entry): entry is string => typeof entry === "string" && entry.trim() !== "")) {
      return { ok: false, reason: `findings[${String(index)}].locations must be an array of non-empty strings` };
    }
    locations = raw.locations.map((entry) => entry.trim());
  }

  const summary = nonEmptyTrimmed(raw.summary);
  if (summary === undefined) {
    return { ok: false, reason: `findings[${String(index)}].summary must be a non-empty string` };
  }
  const evidence = nonEmptyTrimmed(raw.evidence);
  if (evidence === undefined) {
    return { ok: false, reason: `findings[${String(index)}].evidence must be a non-empty string` };
  }
  const suggestedFix = nonEmptyTrimmed(raw.suggestedFix);
  if (suggestedFix === undefined) {
    return { ok: false, reason: `findings[${String(index)}].suggestedFix must be a non-empty string` };
  }

  return {
    ok: true,
    finding: {
      id,
      axis,
      severity,
      file,
      ...(line !== undefined ? { line } : {}),
      ...(locations !== undefined ? { locations } : {}),
      summary,
      evidence,
      suggestedFix,
    },
  };
};

const normalisePriorStatus = (
  raw: string,
): { readonly status: PriorFindingStatus; readonly recognised: boolean } => {
  const cleaned = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (cleaned === "fixed") return { status: "fixed", recognised: true };
  if (cleaned === "withdrawn") return { status: "withdrawn", recognised: true };
  if (cleaned === "still-open" || cleaned === "open") return { status: "still-open", recognised: true };
  return { status: "still-open", recognised: false };
};

/**
 * Parses and fail-closed normalises a reviewer verdict from either native
 * structured output or text containing JSON / `<verdict>...</verdict>`.
 */
export const parseReviewVerdict = (input: ParseReviewVerdictInput): ParseReviewVerdictResult => {
  let rawValue: unknown;
  if (input.structuredOutput !== undefined) {
    rawValue = input.structuredOutput;
  } else {
    const extracted = extractJsonCandidate(input.text ?? "");
    if (!extracted.ok) return extracted;
    rawValue = extracted.value;
  }

  if (!isRecord(rawValue)) {
    return { ok: false, reason: "review verdict must be a JSON object" };
  }

  const rawVerdict = typeof rawValue.verdict === "string" ? rawValue.verdict.trim().toLowerCase() : undefined;
  if (rawVerdict !== "approve" && rawVerdict !== "request-changes") {
    return {
      ok: false,
      reason: `review verdict must be "approve" or "request-changes" (got "${String(rawValue.verdict)}")`,
    };
  }

  const summary = typeof rawValue.summary === "string" ? rawValue.summary.trim() : undefined;
  if (summary === undefined) {
    return { ok: false, reason: "review verdict summary must be a string" };
  }

  if (!Array.isArray(rawValue.findings)) {
    return { ok: false, reason: "review verdict findings must be an array" };
  }
  const findings: ReviewFinding[] = [];
  for (let i = 0; i < rawValue.findings.length; i += 1) {
    const parsedFinding = parseFindingEntry(rawValue.findings[i], i);
    if (!parsedFinding.ok) return parsedFinding;
    findings.push(parsedFinding.finding);
  }

  if (!Array.isArray(rawValue.priorFindings)) {
    return { ok: false, reason: "review verdict priorFindings must be an array" };
  }
  const priorFindings: PriorFindingDisposition[] = [];
  const parseIssues: FindingAccountingIssue[] = [];

  for (let i = 0; i < rawValue.priorFindings.length; i += 1) {
    const entry: unknown = rawValue.priorFindings[i];
    if (!isRecord(entry)) {
      return { ok: false, reason: `priorFindings[${String(i)}] must be an object` };
    }
    const id = nonEmptyTrimmed(entry.id);
    if (id === undefined || !FINDING_ID_PATTERN.test(id)) {
      return { ok: false, reason: `priorFindings[${String(i)}].id must be a non-empty finding identifier` };
    }
    if (typeof entry.status !== "string" || entry.status.trim() === "") {
      return { ok: false, reason: `priorFindings[${String(i)}].status must be a non-empty string` };
    }
    if (typeof entry.evidence !== "string") {
      return { ok: false, reason: `priorFindings[${String(i)}].evidence must be a string` };
    }

    const evidence = entry.evidence.trim();
    const normalised = normalisePriorStatus(entry.status);
    let status: PriorFindingStatus = normalised.status;
    let note: string | undefined;

    if (!normalised.recognised) {
      note = `unrecognised status "${entry.status.trim()}" downgraded fail-closed to "still-open"`;
      parseIssues.push({
        code: "unknown-status",
        findingId: id,
        detail: `finding ${id}: ${note}`,
      });
    } else if ((status === "fixed" || status === "withdrawn") && evidence === "") {
      const claimed = status;
      status = "still-open";
      note = `claimed "${claimed}" without concrete evidence; downgraded fail-closed to "still-open"`;
      parseIssues.push({
        code: "missing-evidence",
        findingId: id,
        detail: `finding ${id}: ${note}`,
      });
    }

    priorFindings.push({
      id,
      status,
      evidence,
      ...(note !== undefined ? { note } : {}),
    });
  }

  const hasStillOpen = priorFindings.some((item) => item.status === "still-open");
  const canApprove = rawVerdict === "approve" && findings.length === 0 && !hasStillOpen && parseIssues.length === 0;
  const verdict: ReviewVerdictDecision = canApprove ? "approve" : "request-changes";

  return {
    ok: true,
    verdict: {
      verdict,
      approved: canApprove,
      summary,
      findings,
      priorFindings,
      parseIssues,
    },
  };
};

export interface ReconcileReviewVerdictInput {
  readonly parsed: ParsedReviewVerdict;
  /** Findings still open entering this review round (empty on Round 1). */
  readonly priorOutstanding: readonly ReviewFinding[];
  /** All finding IDs ever issued in earlier rounds (to reject ID collisions). */
  readonly knownFindingIds: ReadonlySet<string>;
}

const UNACCOUNTED_EVIDENCE =
  "Reviewer omitted this prior finding from priorFindings; carried forward fail-closed as still-open.";

/**
 * Enforces strict ID-based finding accounting on a parsed review verdict:
 * - Rejects missing, duplicated, unknown, or evidence-free prior finding entries.
 * - Rejects duplicate new finding IDs or IDs colliding with earlier rounds.
 * - Preserves every still-open or unaccounted prior finding alongside valid new findings.
 * - Grants approval ONLY when zero accounting issues and zero outstanding findings remain.
 */
export const reconcileReviewVerdict = ({
  parsed,
  priorOutstanding,
  knownFindingIds,
}: ReconcileReviewVerdictInput): ReconciledReviewVerdict => {
  const accountingIssues: FindingAccountingIssue[] = [...parsed.parseIssues];
  const priorById = new Map<string, ReviewFinding>(priorOutstanding.map((f) => [f.id, f]));
  const seenPriorIds = new Map<string, number>();
  const duplicatePriorIds = new Set<string>();
  const reconciledPrior: PriorFindingDisposition[] = [];

  for (const entry of parsed.priorFindings) {
    if (!priorById.has(entry.id)) {
      accountingIssues.push({
        code: "unknown-prior-id",
        findingId: entry.id,
        detail:
          priorOutstanding.length === 0
            ? `priorFindings referenced "${entry.id}", but no prior findings existed in earlier rounds`
            : `priorFindings referenced unknown or already-closed finding ID "${entry.id}"`,
      });
      reconciledPrior.push(entry);
      continue;
    }
    const count = (seenPriorIds.get(entry.id) ?? 0) + 1;
    seenPriorIds.set(entry.id, count);
    if (count > 1) {
      duplicatePriorIds.add(entry.id);
      accountingIssues.push({
        code: "duplicate-prior-id",
        findingId: entry.id,
        detail: `priorFindings listed finding ID "${entry.id}" more than once`,
      });
    }
    reconciledPrior.push(entry);
  }

  // Determine final disposition per expected prior finding ID.
  const dispositionById = new Map<string, PriorFindingDisposition>();
  for (const entry of reconciledPrior) {
    if (!priorById.has(entry.id)) continue;
    if (duplicatePriorIds.has(entry.id)) {
      dispositionById.set(entry.id, {
        id: entry.id,
        status: "still-open",
        evidence: entry.evidence || "Duplicate disposition rejected fail-closed.",
        note: "duplicate priorFindings entry downgraded fail-closed to still-open",
      });
    } else {
      dispositionById.set(entry.id, entry);
    }
  }

  // Carry forward any missing prior findings fail-closed.
  for (const prior of priorOutstanding) {
    if (!seenPriorIds.has(prior.id)) {
      accountingIssues.push({
        code: "missing-prior-id",
        findingId: prior.id,
        detail: `reviewer omitted prior finding "${prior.id}" from priorFindings`,
      });
      const carried: PriorFindingDisposition = {
        id: prior.id,
        status: "still-open",
        evidence: UNACCOUNTED_EVIDENCE,
        note: "carried forward fail-closed because reviewer omitted this finding ID",
      };
      reconciledPrior.push(carried);
      dispositionById.set(prior.id, carried);
    }
  }

  // Validate new finding IDs against duplicates and collisions with earlier rounds.
  const seenNewIds = new Set<string>();
  const acceptedNewFindings: ReviewFinding[] = [];
  for (const finding of parsed.findings) {
    if (seenNewIds.has(finding.id)) {
      accountingIssues.push({
        code: "duplicate-finding-id",
        findingId: finding.id,
        detail: `findings listed duplicate finding ID "${finding.id}" in the same review round`,
      });
      continue;
    }
    seenNewIds.add(finding.id);
    if (knownFindingIds.has(finding.id)) {
      accountingIssues.push({
        code: "colliding-finding-id",
        findingId: finding.id,
        detail: `new finding ID "${finding.id}" collides with a finding ID from an earlier round`,
      });
      // Still keep the finding open if not already carried from priorOutstanding.
      if (!priorById.has(finding.id)) {
        acceptedNewFindings.push(finding);
      }
      continue;
    }
    acceptedNewFindings.push(finding);
  }

  // Build next outstanding findings: all still-open prior findings + all new findings.
  const outstandingFindings: ReviewFinding[] = [];
  for (const prior of priorOutstanding) {
    const disp = dispositionById.get(prior.id);
    if (disp === undefined || disp.status === "still-open") {
      outstandingFindings.push(prior);
    }
  }
  for (const finding of acceptedNewFindings) {
    outstandingFindings.push(finding);
  }

  const approved =
    parsed.approved &&
    accountingIssues.length === 0 &&
    outstandingFindings.length === 0;

  return {
    verdict: approved ? "approve" : "request-changes",
    approved,
    summary: parsed.summary,
    findings: acceptedNewFindings,
    priorFindings: reconciledPrior,
    outstandingFindings,
    accountingIssues,
  };
};

export interface ReviewApprovalTarget {
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly policyDigest?: string;
}

export type ReviewApprovalValidation =
  | { readonly valid: true }
  | {
      readonly valid: false;
      readonly reasonCode: "base-drift" | "head-mismatch" | "policy-mismatch";
      readonly detail: string;
    };

/**
 * Validates that an approved review record still binds to the exact current
 * immediate parent commit (`baseBranch@baseSha`), candidate commit (`headSha`),
 * and optional policy digest. Parent-only movement invalidates prior approval.
 */
export const validateReviewApproval = (
  approval: ApprovedReviewEvidence,
  current: ReviewApprovalTarget,
): ReviewApprovalValidation => {
  if (approval.baseBranch !== current.baseBranch || approval.baseSha !== current.baseSha) {
    return {
      valid: false,
      reasonCode: "base-drift",
      detail: `approved review was bound to base ${approval.baseBranch}@${shortSha(approval.baseSha)}, which drifted to ${current.baseBranch}@${shortSha(current.baseSha)}`,
    };
  }
  if (approval.headSha !== current.headSha) {
    return {
      valid: false,
      reasonCode: "head-mismatch",
      detail: `approved review was bound to commit ${shortSha(approval.headSha)}, not ${shortSha(current.headSha)}`,
    };
  }
  if (current.policyDigest !== undefined && approval.policyDigest !== current.policyDigest) {
    return {
      valid: false,
      reasonCode: "policy-mismatch",
      detail: "approved review policy digest no longer matches the active runner configuration",
    };
  }
  return { valid: true };
};
