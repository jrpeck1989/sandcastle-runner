/**
 * Unforgeable capability-backed proof tokens for live preflight runs.
 *
 * Each `LiveProofAuthority` keeps private, non-exported `WeakMap` registries.
 * Neither spoofed stdout text, JSON deserialization, shallow cloning, nor a
 * second untrusted authority instance can forge a proof accepted by a trusted
 * authority's `verifyRoleProof` or `verifyPreflightProof` capability.
 */
import type { HarnessId, Role } from "./harness-registry.ts";

declare const ROLE_LIVE_PROOF_BRAND: unique symbol;
declare const PREFLIGHT_LIVE_PROOF_BRAND: unique symbol;

export type LiveProofIssuer = "live-sandbox-adapter" | "trusted-workflow-verifier";

/** Opaque handle proving one role's probe was executed by a trusted live path. */
export interface RoleLiveProof {
  readonly [ROLE_LIVE_PROOF_BRAND]: "role-live-proof";
  readonly kind: "role-live-proof";
}

/** Opaque handle proving an entire preflight passed on trusted live clients or trusted workflow verification. */
export interface LivePreflightProof {
  readonly [PREFLIGHT_LIVE_PROOF_BRAND]: "preflight-live-proof";
  readonly kind: "preflight-live-proof";
}

export interface RoleProofBinding {
  readonly role: Role;
  readonly harness: HarnessId;
  readonly modelId: string;
}

export interface RoleLiveProofClaims extends RoleProofBinding {
  readonly issuer: LiveProofIssuer;
  readonly issuedAt: string;
}

export interface LivePreflightProofClaims {
  readonly issuer: LiveProofIssuer;
  readonly issuedAt: string;
  readonly roles: readonly RoleProofBinding[];
  readonly repository?: string;
  readonly commitSha?: string;
}

export interface MintRoleProofInput extends RoleProofBinding {
  readonly issuedAt: string;
}

export interface MintPreflightProofInput {
  readonly issuedAt: string;
  readonly roles: readonly RoleProofBinding[];
  readonly repository?: string;
  readonly commitSha?: string;
}

export type RoleLiveProofMinter = (input: MintRoleProofInput) => RoleLiveProof;
export type RoleLiveProofVerifier = (proof: RoleLiveProof | undefined) => RoleLiveProofClaims | undefined;
export type LivePreflightProofMinter = (input: MintPreflightProofInput) => LivePreflightProof;
export type LivePreflightProofVerifier = (proof: LivePreflightProof | undefined) => LivePreflightProofClaims | undefined;

export interface LiveProofAuthority {
  readonly issuer: LiveProofIssuer;
  readonly mintRoleProof: RoleLiveProofMinter;
  readonly verifyRoleProof: RoleLiveProofVerifier;
  readonly mintPreflightProof: LivePreflightProofMinter;
  readonly verifyPreflightProof: LivePreflightProofVerifier;
}

/**
 * Creates a capability-isolated proof authority. Only the live sandbox probe
 * adapter or trusted workflow verifier should hold the `mint*` functions;
 * pure preflight and claim-gate logic receive only the `verify*` functions.
 */
export const createLiveProofAuthority = (issuer: LiveProofIssuer): LiveProofAuthority => {
  const roleProofs = new WeakMap<object, RoleLiveProofClaims>();
  const preflightProofs = new WeakMap<object, LivePreflightProofClaims>();

  const mintRoleProof: RoleLiveProofMinter = (input) => {
    const token = Object.freeze({ kind: "role-live-proof" }) as RoleLiveProof;
    roleProofs.set(
      token,
      Object.freeze({
        role: input.role,
        harness: input.harness,
        modelId: input.modelId,
        issuer,
        issuedAt: input.issuedAt,
      }),
    );
    return token;
  };

  const verifyRoleProof: RoleLiveProofVerifier = (proof) => {
    if (proof === undefined || typeof proof !== "object") return undefined;
    return roleProofs.get(proof);
  };

  const mintPreflightProof: LivePreflightProofMinter = (input) => {
    const token = Object.freeze({ kind: "preflight-live-proof" }) as LivePreflightProof;
    const frozenRoles = Object.freeze(
      input.roles.map((entry) =>
        Object.freeze({ role: entry.role, harness: entry.harness, modelId: entry.modelId }),
      ),
    );
    preflightProofs.set(
      token,
      Object.freeze({
        issuer,
        issuedAt: input.issuedAt,
        roles: frozenRoles,
        ...(input.repository !== undefined ? { repository: input.repository } : {}),
        ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
      }),
    );
    return token;
  };

  const verifyPreflightProof: LivePreflightProofVerifier = (proof) => {
    if (proof === undefined || typeof proof !== "object") return undefined;
    return preflightProofs.get(proof);
  };

  return Object.freeze({
    issuer,
    mintRoleProof,
    verifyRoleProof,
    mintPreflightProof,
    verifyPreflightProof,
  });
};

/** Verifies that a live preflight proof covers every expected active role with matching harness and modelId. */
export const proofMatchesRoles = (
  claims: LivePreflightProofClaims,
  expectedRoles: readonly RoleProofBinding[],
): boolean => {
  if (expectedRoles.length === 0 || claims.roles.length !== expectedRoles.length) return false;
  for (const expected of expectedRoles) {
    const matched = claims.roles.find(
      (actual) =>
        actual.role === expected.role &&
        actual.harness === expected.harness &&
        actual.modelId === expected.modelId,
    );
    if (matched === undefined) return false;
  }
  return true;
};
