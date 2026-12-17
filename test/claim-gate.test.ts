import { describe, expect, it } from "vitest";
import {
  authoriseClaim,
  brandLiveWriter,
  brandSimulatedWriter,
  isLiveWriter,
  isSimulatedWriter,
  validateParentSpecification,
  type ClaimPreflightReport,
  type ClaimRequest,
  type LiveRepositoryWriter,
  type SimulatedRepositoryWriter,
} from "../src/core/claim-gate.ts";
import { getDefaultRegistry } from "../src/core/harness-registry.ts";
import { createLiveProofAuthority, type LivePreflightProof } from "../src/core/live-proof.ts";

const makePassingReport = (overrides: Partial<ClaimPreflightReport> = {}): ClaimPreflightReport => ({
  ready: true,
  stage: "ready",
  probeSource: "simulated",
  roles: [
    { role: "implement", harness: "claude-code", modelId: "claude-opus-5-5", verified: true, status: "pass" },
    { role: "review", harness: "claude-code", modelId: "claude-fable-5-2", verified: true, status: "pass" },
    { role: "fix", harness: "claude-code", modelId: "claude-opus-5-5", verified: true, status: "pass" },
  ],
  ...overrides,
});

describe("unforgeable claim gate", () => {
  const registry = getDefaultRegistry();
  const simWriter = brandSimulatedWriter({ kind: "in-memory-double" });
  const liveWriter = brandLiveWriter({ kind: "real-github-host" });

  it("enforces structural compile-time and runtime separation between simulated mode and live repository writers", () => {
    expect(isSimulatedWriter(simWriter)).toBe(true);
    expect(isLiveWriter(simWriter)).toBe(false);
    expect(isLiveWriter(liveWriter)).toBe(true);
    expect(isSimulatedWriter(liveWriter)).toBe(false);

    // Compile-time check: pairing simulated mode with a real live writer is a TypeScript error.
    // @ts-expect-error simulated mode cannot accept a live repository writer
    const compileTimeMismatch: ClaimRequest = {
      mode: "simulated",
      writer: liveWriter,
      report: makePassingReport(),
    };
    // Runtime check: even if bypassed with casts, authoriseClaim rejects the mismatched writer.
    const runtimeRejected = authoriseClaim(compileTimeMismatch);
    expect(runtimeRejected.ok).toBe(false);
    if (!runtimeRejected.ok) {
      expect(runtimeRejected.reasons.some((r) => r.includes("simulated"))).toBe(true);
    }

    // Unbranded plain object pretending to be a writer is also rejected at runtime.
    const forgedWriter = { writerKind: "simulated", target: {} } as unknown as SimulatedRepositoryWriter;
    const unbrandedRejected = authoriseClaim({
      mode: "simulated",
      writer: forgedWriter,
      report: makePassingReport(),
    });
    expect(unbrandedRejected.ok).toBe(false);

    const forgedLiveWriter = { writerKind: "live", target: {} } as unknown as LiveRepositoryWriter;
    const authority = createLiveProofAuthority("live-sandbox-adapter");
    const proof = authority.mintPreflightProof({
      issuedAt: "2026-12-17T00:00:00.000Z",
      roles: [
        { role: "implement", harness: "claude-code", modelId: "claude-opus-5-5" },
        { role: "review", harness: "claude-code", modelId: "claude-fable-5-2" },
        { role: "fix", harness: "claude-code", modelId: "claude-opus-5-5" },
      ],
    });
    const unbrandedLiveRejected = authoriseClaim({
      mode: "live",
      writer: forgedLiveWriter,
      report: makePassingReport({ probeSource: "live", liveProof: proof }),
      verifyLiveProof: authority.verifyPreflightProof,
    });
    expect(unbrandedLiveRejected.ok).toBe(false);
  });

  it("refuses live claims whose report has live-shaped probeSource without an unforgeable proof token", () => {
    const authority = createLiveProofAuthority("live-sandbox-adapter");
    const spoofedNoToken = authoriseClaim({
      mode: "live",
      writer: liveWriter,
      report: makePassingReport({ probeSource: "live" }),
      verifyLiveProof: authority.verifyPreflightProof,
    });
    expect(spoofedNoToken.ok).toBe(false);
    if (!spoofedNoToken.ok) {
      expect(spoofedNoToken.reasons.some((r) => r.includes("proof"))).toBe(true);
    }

    const fakeToken = { issuer: "live-sandbox-adapter" } as unknown as LivePreflightProof;
    const spoofedFakeToken = authoriseClaim({
      mode: "live",
      writer: liveWriter,
      report: makePassingReport({ probeSource: "live", liveProof: fakeToken }),
      verifyLiveProof: authority.verifyPreflightProof,
    });
    expect(spoofedFakeToken.ok).toBe(false);

    // Token from a different/untrusted authority must also be rejected.
    const foreignAuthority = createLiveProofAuthority("live-sandbox-adapter");
    const foreignProof = foreignAuthority.mintPreflightProof({
      issuedAt: "2026-12-17T00:00:00.000Z",
      roles: [
        { role: "implement", harness: "claude-code", modelId: "claude-opus-5-5" },
        { role: "review", harness: "claude-code", modelId: "claude-fable-5-2" },
        { role: "fix", harness: "claude-code", modelId: "claude-opus-5-5" },
      ],
    });
    const foreignRejected = authoriseClaim({
      mode: "live",
      writer: liveWriter,
      report: makePassingReport({ probeSource: "live", liveProof: foreignProof }),
      verifyLiveProof: authority.verifyPreflightProof,
    });
    expect(foreignRejected.ok).toBe(false);
  });

  it("refuses live claims when the proof token roles do not match the report roles", () => {
    const authority = createLiveProofAuthority("live-sandbox-adapter");
    const mismatchedProof = authority.mintPreflightProof({
      issuedAt: "2026-12-17T00:00:00.000Z",
      roles: [
        { role: "implement", harness: "claude-code", modelId: "claude-fable-5-2" },
        { role: "review", harness: "claude-code", modelId: "claude-fable-5-2" },
        { role: "fix", harness: "claude-code", modelId: "claude-opus-5-5" },
      ],
    });

    const result = authoriseClaim({
      mode: "live",
      writer: liveWriter,
      report: makePassingReport({ probeSource: "live", liveProof: mismatchedProof }),
      verifyLiveProof: authority.verifyPreflightProof,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reasons.some((r) => r.includes("match"))).toBe(true);
    }
  });

  it("authorises live claims when verified models, live harness capability, valid proof, live writer, and valid parent spec all pass", () => {
    const authority = createLiveProofAuthority("live-sandbox-adapter");
    const proof = authority.mintPreflightProof({
      issuedAt: "2026-12-17T00:00:00.000Z",
      roles: [
        { role: "implement", harness: "claude-code", modelId: "claude-opus-5-5" },
        { role: "review", harness: "claude-code", modelId: "claude-fable-5-2" },
        { role: "fix", harness: "claude-code", modelId: "claude-opus-5-5" },
      ],
    });

    const authorised = authoriseClaim({
      mode: "live",
      writer: liveWriter,
      report: makePassingReport({ probeSource: "live", liveProof: proof }),
      verifyLiveProof: authority.verifyPreflightProof,
      registry,
      parentSpec: { id: 1, title: "Parent Spec", body: "## Requirements\nDeliver cleanly." },
    });
    expect(authorised).toEqual({ ok: true });
  });

  it("refuses empty or whitespace-only parent specifications before claiming", () => {
    expect(validateParentSpecification(null)).toEqual({ ok: true });
    expect(validateParentSpecification({ id: 1, title: "Spec", body: "Non-empty spec" })).toEqual({ ok: true });

    const emptyCheck = validateParentSpecification({ id: 1, title: "Spec", body: "   \n\t  " });
    expect(emptyCheck.ok).toBe(false);

    const refused = authoriseClaim({
      mode: "simulated",
      writer: simWriter,
      report: makePassingReport(),
      parentSpec: { id: 1, title: "Empty Spec", body: "   " },
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.reasons.some((r) => r.includes("empty body"))).toBe(true);
    }
  });

  it("refuses unverified models and harnesses disabled for live execution via verifiedCapabilities", () => {
    const authority = createLiveProofAuthority("live-sandbox-adapter");
    const proof = authority.mintPreflightProof({
      issuedAt: "2026-12-17T00:00:00.000Z",
      roles: [
        { role: "implement", harness: "codex", modelId: "gpt-6.2-sol" },
        { role: "review", harness: "claude-code", modelId: "claude-fable-5-2" },
        { role: "fix", harness: "codex", modelId: "gpt-6.2-sol" },
      ],
    });

    const refused = authoriseClaim({
      mode: "live",
      writer: liveWriter,
      report: makePassingReport({
        probeSource: "live",
        liveProof: proof,
        roles: [
          { role: "implement", harness: "codex", modelId: "gpt-6.2-sol", verified: false, status: "pass" },
          { role: "review", harness: "claude-code", modelId: "claude-fable-5-2", verified: true, status: "pass" },
          { role: "fix", harness: "codex", modelId: "gpt-6.2-sol", verified: false, status: "pass" },
        ],
      }),
      verifyLiveProof: authority.verifyPreflightProof,
      registry,
      verifiedCapabilities: {
        requireVerifiedModels: true,
        harnesses: { codex: { liveSupported: false } },
      },
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.reasons.some((r) => r.includes("not verified"))).toBe(true);
      expect(refused.reasons.some((r) => r.includes("liveSupported") || r.includes("not enabled for live"))).toBe(true);
    }
  });
});
