import { describe, expect, it } from "vitest";
import {
  CHECKPOINT_SCHEMA_VERSION,
  computePolicyDigest,
  createInMemoryCheckpointStore,
  evaluateCheckpointResume,
  parseCheckpointRecord,
  type CheckpointRecord,
} from "../src/core/checkpoint.ts";
import { parseRunnerConfig } from "../src/core/config-schema.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_HEAD = "c".repeat(40);
const SHA_OTHER_HEAD = "d".repeat(40);

const defaultConfig = (() => {
  const res = parseRunnerConfig({ schemaVersion: 1 });
  if (!res.ok) throw new Error("unexpected invalid default config");
  return res.config;
})();

const makeDigest = (overrides: { checkCommand?: string; skillsCommit?: string } = {}) =>
  computePolicyDigest({
    config: defaultConfig,
    checkCommand: overrides.checkCommand ?? "npm run check",
    skillsCommit: overrides.skillsCommit ?? "0".repeat(40),
  });

const makeCheckpoint = (overrides: Partial<CheckpointRecord> = {}): CheckpointRecord => ({
  schemaVersion: CHECKPOINT_SCHEMA_VERSION,
  repositoryId: "example-org/example-repo",
  ticketId: "7",
  branch: "factory/issue-7",
  baseBranch: "main",
  baseSha: SHA_A,
  headSha: SHA_HEAD,
  policyDigest: makeDigest(),
  stage: "implemented",
  round: 0,
  runId: "run-001",
  attempt: 1,
  updatedAt: "2026-12-17T00:00:00Z",
  ...overrides,
});

describe("versioned checkpoints", () => {
  it("computes a deterministic SHA-256 policy digest that changes when policy inputs change", () => {
    const d1 = makeDigest();
    const d2 = makeDigest();
    const dCheckChanged = makeDigest({ checkCommand: "npm test" });
    const dSkillsChanged = makeDigest({ skillsCommit: "1".repeat(40) });

    expect(d1).toMatch(/^[0-9a-f]{64}$/);
    expect(d1).toBe(d2);
    expect(d1).not.toBe(dCheckChanged);
    expect(d1).not.toBe(dSkillsChanged);
  });

  it("parses valid versioned checkpoint records and rejects unsupported schema versions or malformed fields", () => {
    const valid = makeCheckpoint();
    const parsed = parseCheckpointRecord(valid);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.record).toEqual(valid);

    const wrongVersion = parseCheckpointRecord({ ...valid, schemaVersion: 99 });
    expect(wrongVersion.ok).toBe(false);

    const badSha = parseCheckpointRecord({ ...valid, baseSha: "not-a-sha" });
    expect(badSha.ok).toBe(false);

    const badAttempt = parseCheckpointRecord({ ...valid, attempt: 0 });
    expect(badAttempt.ok).toBe(false);

    const kept = makeCheckpoint({ keepCopyOfPull: 12 });
    expect(parseCheckpointRecord(JSON.parse(JSON.stringify(kept)))).toEqual({ ok: true, record: kept });
    for (const keepCopyOfPull of [0, -1, 1.5, "12", null, true]) {
      expect(parseCheckpointRecord({ ...valid, keepCopyOfPull })).toMatchObject({ ok: false });
    }

    const badStage = parseCheckpointRecord({ ...valid, stage: "unknown-stage" });
    expect(badStage.ok).toBe(false);
  });

  it("resumes implemented checkpoints by skipping re-implementation and resumes verified checkpoints by skipping checks", () => {
    const digest = makeDigest();

    const implementedDecision = evaluateCheckpointResume(
      makeCheckpoint({ stage: "implemented", policyDigest: digest }),
      {
        repositoryId: "example-org/example-repo",
        ticketId: "7",
        baseBranch: "main",
        baseSha: SHA_A,
        policyDigest: digest,
        remoteHeadSha: SHA_A,
      },
    );
    expect(implementedDecision.status).toBe("resume");
    if (implementedDecision.status === "resume") {
      expect(implementedDecision.skipImplement).toBe(true);
      expect(implementedDecision.skipVerify).toBe(false);
      expect(implementedDecision.nextAttempt).toBe(2);
    }

    const verifiedDecision = evaluateCheckpointResume(
      makeCheckpoint({ stage: "verified", checkStatus: "passed", policyDigest: digest }),
      {
        repositoryId: "example-org/example-repo",
        ticketId: "7",
        baseBranch: "main",
        baseSha: SHA_A,
        policyDigest: digest,
        remoteHeadSha: SHA_HEAD,
      },
    );
    expect(verifiedDecision.status).toBe("resume");
    if (verifiedDecision.status === "resume") {
      expect(verifiedDecision.skipImplement).toBe(true);
      expect(verifiedDecision.skipVerify).toBe(true);
      expect(verifiedDecision.nextAttempt).toBe(2);
    }
  });

  it("invalidates checkpoints on base drift, policy digest mismatch, repo/ticket mismatch, or verified head drift", () => {
    const digest = makeDigest();
    const cp = makeCheckpoint({ stage: "verified", checkStatus: "passed", policyDigest: digest });

    const baseDrift = evaluateCheckpointResume(cp, {
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      baseBranch: "main",
      baseSha: SHA_B,
      policyDigest: digest,
      remoteHeadSha: SHA_HEAD,
    });
    expect(baseDrift.status).toBe("invalidate");
    if (baseDrift.status === "invalidate") expect(baseDrift.reasonCode).toBe("base-drift");

    const policyMismatch = evaluateCheckpointResume(cp, {
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      baseBranch: "main",
      baseSha: SHA_A,
      policyDigest: makeDigest({ checkCommand: "different check" }),
      remoteHeadSha: SHA_HEAD,
    });
    expect(policyMismatch.status).toBe("invalidate");
    if (policyMismatch.status === "invalidate") expect(policyMismatch.reasonCode).toBe("policy-mismatch");

    const headMismatch = evaluateCheckpointResume(cp, {
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      baseBranch: "main",
      baseSha: SHA_A,
      policyDigest: digest,
      remoteHeadSha: SHA_OTHER_HEAD,
    });
    expect(headMismatch.status).toBe("invalidate");
    if (headMismatch.status === "invalidate") expect(headMismatch.reasonCode).toBe("head-mismatch");

    const repoMismatch = evaluateCheckpointResume(cp, {
      repositoryId: "example-org/other-repo",
      ticketId: "7",
      baseBranch: "main",
      baseSha: SHA_A,
      policyDigest: digest,
      remoteHeadSha: SHA_HEAD,
    });
    expect(repoMismatch.status).toBe("invalidate");
    if (repoMismatch.status === "invalidate") expect(repoMismatch.reasonCode).toBe("repository-mismatch");
  });

  it("stores, loads, and clears checkpoints in memory keyed by repository and ticket", async () => {
    const store = createInMemoryCheckpointStore();
    const cp = makeCheckpoint();
    expect(await store.load(cp.repositoryId, cp.ticketId)).toBeNull();
    await store.save(cp);
    expect(await store.load(cp.repositoryId, cp.ticketId)).toEqual(cp);
    await store.clear(cp.repositoryId, cp.ticketId);
    expect(await store.load(cp.repositoryId, cp.ticketId)).toBeNull();
  });

  it("persists, resumes, and invalidates reviewed and fixed checkpoints across review/fix rounds", () => {
    const digest = makeDigest();
    const reviewState = {
      reviewRound: 2,
      fixCyclesRun: 1,
      outstandingFindings: [
        {
          id: "F-1",
          axis: "correctness" as const,
          severity: "blocking" as const,
          file: "src/app.ts",
          line: 10,
          summary: "Missing guard",
          evidence: "src/app.ts:10 throws on empty input",
          suggestedFix: "Add empty guard",
        },
      ],
      allFindingIds: ["F-1"],
      rounds: [],
      lastFixResponse: "F-1 — fixed — added guard",
    };
    const reviewed = makeCheckpoint({
      stage: "reviewed",
      round: 2,
      checkStatus: "passed",
      policyDigest: digest,
      reviewState,
    });

    const parsed = parseCheckpointRecord(reviewed);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.record.reviewState?.fixCyclesRun).toBe(1);
      expect(parsed.record.reviewState?.outstandingFindings.map((f) => f.id)).toEqual(["F-1"]);
    }

    const resumeReviewed = evaluateCheckpointResume(reviewed, {
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      baseBranch: "main",
      baseSha: SHA_A,
      policyDigest: digest,
      remoteHeadSha: SHA_HEAD,
    });
    expect(resumeReviewed.status).toBe("resume");
    if (resumeReviewed.status === "resume") {
      expect(resumeReviewed.skipImplement).toBe(true);
      expect(resumeReviewed.skipVerify).toBe(true);
    }

    const driftReviewed = evaluateCheckpointResume(reviewed, {
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      baseBranch: "main",
      baseSha: SHA_B,
      policyDigest: digest,
      remoteHeadSha: SHA_HEAD,
    });
    expect(driftReviewed.status).toBe("invalidate");
    if (driftReviewed.status === "invalidate") {
      expect(driftReviewed.reasonCode).toBe("base-drift");
    }

    const fixedUnverified = makeCheckpoint({
      stage: "fixed",
      round: 1,
      policyDigest: digest,
      reviewState,
    });
    const resumeFixed = evaluateCheckpointResume(fixedUnverified, {
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      baseBranch: "main",
      baseSha: SHA_A,
      policyDigest: digest,
      remoteHeadSha: SHA_A,
    });
    expect(resumeFixed.status).toBe("resume");
    if (resumeFixed.status === "resume") {
      expect(resumeFixed.skipImplement).toBe(true);
      expect(resumeFixed.skipVerify).toBe(false);
    }
  });
});
