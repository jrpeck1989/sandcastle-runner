import { describe, expect, it } from "vitest";
import {
  REVIEW_VERDICT_JSON_SCHEMA,
  parseReviewVerdict,
  reconcileReviewVerdict,
  validateReviewApproval,
  type ApprovedReviewEvidence,
  type ReviewFinding,
} from "../src/core/review-verdict.ts";

const finding = (id: string, overrides: Partial<ReviewFinding> = {}): ReviewFinding => ({
  id,
  axis: "correctness",
  severity: "blocking",
  file: "src/app.ts",
  line: 42,
  summary: `Defect ${id}`,
  evidence: `src/app.ts:42 returns null on invalid input (${id})`,
  suggestedFix: `Validate input before returning (${id})`,
  ...overrides,
});

describe("REVIEW_VERDICT_JSON_SCHEMA", () => {
  it("declares a strict JSON schema with verdict, summary, findings, and priorFindings", () => {
    expect(REVIEW_VERDICT_JSON_SCHEMA.type).toBe("object");
    expect(REVIEW_VERDICT_JSON_SCHEMA.additionalProperties).toBe(false);
    expect(REVIEW_VERDICT_JSON_SCHEMA.required).toEqual(
      expect.arrayContaining(["verdict", "summary", "findings", "priorFindings"]),
    );
  });
});

describe("parseReviewVerdict", () => {
  it("parses a native structuredOutput object directly", () => {
    const parsed = parseReviewVerdict({
      structuredOutput: {
        verdict: "approve",
        summary: "All acceptance criteria satisfied and checks passed.",
        findings: [],
        priorFindings: [],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.verdict.verdict).toBe("approve");
    expect(parsed.verdict.approved).toBe(true);
    expect(parsed.verdict.findings).toEqual([]);
    expect(parsed.verdict.priorFindings).toEqual([]);
    expect(parsed.verdict.parseIssues).toEqual([]);
  });

  it("extracts the last <verdict> block when narration includes earlier examples", () => {
    const text = [
      'Example: <verdict>{"verdict":"approve","summary":"example","findings":[],"priorFindings":[]}</verdict>',
      "Now the actual review verdict:",
      `<verdict>${JSON.stringify({
        verdict: "request-changes",
        summary: "Found one issue.",
        findings: [finding("F-1")],
        priorFindings: [],
      })}</verdict>`,
    ].join("\n");

    const parsed = parseReviewVerdict({ text });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.verdict.verdict).toBe("request-changes");
    expect(parsed.verdict.approved).toBe(false);
    expect(parsed.verdict.findings.map((f) => f.id)).toEqual(["F-1"]);
  });

  it("parses raw JSON and fenced JSON when no <verdict> tag is used", () => {
    const raw = JSON.stringify({
      verdict: "approve",
      summary: "Looks good.",
      findings: [],
      priorFindings: [],
    });
    const direct = parseReviewVerdict({ text: raw });
    expect(direct.ok).toBe(true);

    const fenced = parseReviewVerdict({ text: `Here is my review:\n\`\`\`json\n${raw}\n\`\`\`` });
    expect(fenced.ok).toBe(true);
  });

  it("rejects malformed JSON, missing verdict, or findings without required evidence/fields", () => {
    expect(parseReviewVerdict({ text: "not json at all" }).ok).toBe(false);
    expect(parseReviewVerdict({ structuredOutput: { verdict: "maybe", summary: "x", findings: [], priorFindings: [] } }).ok).toBe(
      false,
    );
    expect(
      parseReviewVerdict({
        structuredOutput: {
          verdict: "request-changes",
          summary: "missing evidence",
          findings: [{ id: "F-1", axis: "correctness", severity: "blocking", file: "a.ts", line: 1, summary: "bad", evidence: "   ", suggestedFix: "fix" }],
          priorFindings: [],
        },
      }).ok,
    ).toBe(false);
    expect(
      parseReviewVerdict({
        structuredOutput: {
          verdict: "request-changes",
          summary: "invalid id",
          findings: [{ id: "   ", axis: "correctness", severity: "blocking", file: "a.ts", line: 1, summary: "bad", evidence: "ev", suggestedFix: "fix" }],
          priorFindings: [],
        },
      }).ok,
    ).toBe(false);
  });

  it("downgrades evidence-free fixed/withdrawn and unknown prior statuses fail-closed to still-open and blocks approval", () => {
    const parsed = parseReviewVerdict({
      structuredOutput: {
        verdict: "approve",
        summary: "Claiming approval despite missing evidence",
        findings: [],
        priorFindings: [
          { id: "F-1", status: "fixed", evidence: "   " },
          { id: "F-2", status: "withdrawn", evidence: "" },
          { id: "F-3", status: "deferred", evidence: "will fix later" },
        ],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.verdict.approved).toBe(false);
    expect(parsed.verdict.verdict).toBe("request-changes");
    expect(parsed.verdict.priorFindings.map((p) => ({ id: p.id, status: p.status }))).toEqual([
      { id: "F-1", status: "still-open" },
      { id: "F-2", status: "still-open" },
      { id: "F-3", status: "still-open" },
    ]);
    expect(parsed.verdict.parseIssues.map((i) => i.code)).toEqual([
      "missing-evidence",
      "missing-evidence",
      "unknown-status",
    ]);
  });

  it("forces request-changes if verdict claims approve while new findings are present", () => {
    const parsed = parseReviewVerdict({
      structuredOutput: {
        verdict: "approve",
        summary: "Contradictory verdict",
        findings: [finding("F-1")],
        priorFindings: [],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.verdict.approved).toBe(false);
    expect(parsed.verdict.verdict).toBe("request-changes");
  });
});

describe("reconcileReviewVerdict — strict finding accounting", () => {
  it("approves when every prior finding is fixed or withdrawn with concrete evidence and no new findings exist", () => {
    const parsed = parseReviewVerdict({
      structuredOutput: {
        verdict: "approve",
        summary: "All prior findings resolved.",
        findings: [],
        priorFindings: [
          { id: "F-1", status: "fixed", evidence: "Added null guard at src/app.ts:44 and unit test in test/app.test.ts:12" },
          { id: "F-2", status: "withdrawn", evidence: "Fixer rebuttal verified: helper already throws on empty string at src/util.ts:19" },
        ],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const reconciled = reconcileReviewVerdict({
      parsed: parsed.verdict,
      priorOutstanding: [finding("F-1"), finding("F-2")],
      knownFindingIds: new Set(["F-1", "F-2"]),
    });

    expect(reconciled.approved).toBe(true);
    expect(reconciled.verdict).toBe("approve");
    expect(reconciled.accountingIssues).toEqual([]);
    expect(reconciled.outstandingFindings).toEqual([]);
  });

  it("blocks approval and carries forward any missing prior finding ID", () => {
    const parsed = parseReviewVerdict({
      structuredOutput: {
        verdict: "approve",
        summary: "Looks good!",
        findings: [],
        priorFindings: [{ id: "F-1", status: "fixed", evidence: "Resolved in src/app.ts:45" }],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const reconciled = reconcileReviewVerdict({
      parsed: parsed.verdict,
      priorOutstanding: [finding("F-1"), finding("F-2")],
      knownFindingIds: new Set(["F-1", "F-2"]),
    });

    expect(reconciled.approved).toBe(false);
    expect(reconciled.verdict).toBe("request-changes");
    expect(reconciled.accountingIssues.map((i) => i.code)).toContain("missing-prior-id");
    expect(reconciled.outstandingFindings.map((f) => f.id)).toEqual(["F-2"]);
    expect(reconciled.priorFindings.find((p) => p.id === "F-2")?.status).toBe("still-open");
  });

  it("blocks approval on duplicate prior finding IDs (preventing count padding)", () => {
    const parsed = parseReviewVerdict({
      structuredOutput: {
        verdict: "approve",
        summary: "All fixed",
        findings: [],
        priorFindings: [
          { id: "F-1", status: "fixed", evidence: "Fixed at src/app.ts:45" },
          { id: "F-1", status: "fixed", evidence: "Fixed again at src/app.ts:45" },
        ],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const reconciled = reconcileReviewVerdict({
      parsed: parsed.verdict,
      priorOutstanding: [finding("F-1"), finding("F-2")],
      knownFindingIds: new Set(["F-1", "F-2"]),
    });

    expect(reconciled.approved).toBe(false);
    expect(reconciled.accountingIssues.map((i) => i.code)).toEqual(
      expect.arrayContaining(["duplicate-prior-id", "missing-prior-id"]),
    );
    expect(reconciled.outstandingFindings.map((f) => f.id)).toEqual(expect.arrayContaining(["F-1", "F-2"]));
  });

  it("blocks approval on unknown / hallucinated prior finding IDs (including on round 1)", () => {
    const parsed = parseReviewVerdict({
      structuredOutput: {
        verdict: "approve",
        summary: "Approved",
        findings: [],
        priorFindings: [{ id: "F-999", status: "fixed", evidence: "Hallucinated fix" }],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const reconciled = reconcileReviewVerdict({
      parsed: parsed.verdict,
      priorOutstanding: [],
      knownFindingIds: new Set(),
    });

    expect(reconciled.approved).toBe(false);
    expect(reconciled.accountingIssues.map((i) => i.code)).toContain("unknown-prior-id");
  });

  it("blocks approval on duplicate new finding IDs or IDs colliding with earlier rounds", () => {
    const parsed = parseReviewVerdict({
      structuredOutput: {
        verdict: "request-changes",
        summary: "More findings",
        findings: [finding("F-1"), finding("F-3"), finding("F-3")],
        priorFindings: [{ id: "F-1", status: "fixed", evidence: "Resolved at src/app.ts:45" }],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const reconciled = reconcileReviewVerdict({
      parsed: parsed.verdict,
      priorOutstanding: [finding("F-1")],
      knownFindingIds: new Set(["F-1"]),
    });

    expect(reconciled.approved).toBe(false);
    expect(reconciled.accountingIssues.map((i) => i.code)).toEqual(
      expect.arrayContaining(["colliding-finding-id", "duplicate-finding-id"]),
    );
  });
});

describe("validateReviewApproval", () => {
  const approval: ApprovedReviewEvidence = {
    repositoryId: "example-org/example-repo",
    ticketId: "7",
    branch: "factory/issue-7",
    baseBranch: "main",
    baseSha: "1".repeat(40),
    headSha: "2".repeat(40),
    policyDigest: "a".repeat(64),
    reviewerHarness: "claude-code",
    reviewerModelId: "claude-fable-5-2",
    reviewerUnderlyingModel: "claude-fable-5-2",
    implementerHarness: "codex",
    implementerModelId: "gpt-6.2-sol",
    implementerUnderlyingModel: "gpt-6.2-sol",
    distinctReviewerVerified: true,
    approvedRound: 2,
    fixCyclesRun: 1,
    approvedAt: "2026-12-17T12:00:00.000Z",
  };

  it("accepts exact baseBranch, baseSha, headSha, and policyDigest match", () => {
    expect(
      validateReviewApproval(approval, {
        baseBranch: "main",
        baseSha: "1".repeat(40),
        headSha: "2".repeat(40),
        policyDigest: "a".repeat(64),
      }),
    ).toEqual({ valid: true });
  });

  it("invalidates approval on parent-only base movement (baseSha changed while headSha unchanged)", () => {
    const result = validateReviewApproval(approval, {
      baseBranch: "main",
      baseSha: "9".repeat(40),
      headSha: "2".repeat(40),
      policyDigest: "a".repeat(64),
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.reasonCode).toBe("base-drift");
    }
  });

  it("invalidates approval on headSha or policyDigest mismatch", () => {
    const headChanged = validateReviewApproval(approval, {
      baseBranch: "main",
      baseSha: "1".repeat(40),
      headSha: "8".repeat(40),
      policyDigest: "a".repeat(64),
    });
    expect(headChanged.valid).toBe(false);
    if (!headChanged.valid) expect(headChanged.reasonCode).toBe("head-mismatch");

    const policyChanged = validateReviewApproval(approval, {
      baseBranch: "main",
      baseSha: "1".repeat(40),
      headSha: "2".repeat(40),
      policyDigest: "b".repeat(64),
    });
    expect(policyChanged.valid).toBe(false);
    if (!policyChanged.valid) expect(policyChanged.reasonCode).toBe("policy-mismatch");
  });
});
