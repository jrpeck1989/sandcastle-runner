import { describe, expect, it } from "vitest";
import {
  createLiveProofAuthority,
  proofMatchesRoles,
  type LivePreflightProof,
  type RoleLiveProof,
} from "../src/core/live-proof.ts";

describe("unforgeable live preflight proof tokens", () => {
  it("mints opaque role and preflight proofs verifiable only by the issuing authority", () => {
    const trusted = createLiveProofAuthority("live-sandbox-adapter");
    const untrusted = createLiveProofAuthority("live-sandbox-adapter");

    const roleProof = trusted.mintRoleProof({
      role: "implement",
      harness: "claude-code",
      modelId: "claude-opus-5-5",
      issuedAt: "2026-12-17T00:00:00.000Z",
    });

    expect(Object.isFrozen(roleProof)).toBe(true);
    expect(trusted.verifyRoleProof(roleProof)).toEqual({
      role: "implement",
      harness: "claude-code",
      modelId: "claude-opus-5-5",
      issuer: "live-sandbox-adapter",
      issuedAt: "2026-12-17T00:00:00.000Z",
    });

    // A separate authority instance CANNOT verify or forge tokens for the trusted authority.
    expect(untrusted.verifyRoleProof(roleProof)).toBeUndefined();

    const preflightProof = trusted.mintPreflightProof({
      issuedAt: "2026-12-17T00:00:01.000Z",
      roles: [
        { role: "implement", harness: "claude-code", modelId: "claude-opus-5-5" },
        { role: "review", harness: "claude-code", modelId: "claude-fable-5-2" },
        { role: "fix", harness: "claude-code", modelId: "claude-opus-5-5" },
      ],
    });

    const verified = trusted.verifyPreflightProof(preflightProof);
    expect(verified).toBeDefined();
    expect(untrusted.verifyPreflightProof(preflightProof)).toBeUndefined();
    if (verified === undefined) throw new Error("expected verified claims");
    expect(
      proofMatchesRoles(verified, [
        { role: "implement", harness: "claude-code", modelId: "claude-opus-5-5" },
        { role: "review", harness: "claude-code", modelId: "claude-fable-5-2" },
        { role: "fix", harness: "claude-code", modelId: "claude-opus-5-5" },
      ]),
    ).toBe(true);
    expect(
      proofMatchesRoles(verified, [
        { role: "implement", harness: "codex", modelId: "gpt-6.2-sol" },
      ]),
    ).toBe(false);
  });

  it("rejects plain objects, shallow clones, JSON round-trips, and undefined as forged proofs", () => {
    const trusted = createLiveProofAuthority("trusted-workflow-verifier");
    const valid = trusted.mintPreflightProof({
      issuedAt: "2026-12-17T00:00:01.000Z",
      roles: [{ role: "implement", harness: "claude-code", modelId: "claude-opus-5-5" }],
    });

    const shallowClone = { ...(valid as unknown as Record<string, unknown>) } as unknown as LivePreflightProof;
    const jsonClone = JSON.parse(JSON.stringify(valid)) as unknown as LivePreflightProof;
    const spoofedPlain = { issuer: "trusted-workflow-verifier", mode: "live" } as unknown as LivePreflightProof;
    const spoofedRole = { role: "implement", harness: "claude-code", modelId: "claude-opus-5-5" } as unknown as RoleLiveProof;

    expect(trusted.verifyPreflightProof(undefined)).toBeUndefined();
    expect(trusted.verifyPreflightProof(shallowClone)).toBeUndefined();
    expect(trusted.verifyPreflightProof(jsonClone)).toBeUndefined();
    expect(trusted.verifyPreflightProof(spoofedPlain)).toBeUndefined();
    expect(trusted.verifyRoleProof(spoofedRole)).toBeUndefined();
  });
});
