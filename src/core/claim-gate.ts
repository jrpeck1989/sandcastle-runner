/**
 * Unforgeable claim authorisation gate.
 *
 * Enforces three structural safety guarantees before any work can be claimed:
 * 1. Live claim authorisation requires an opaque, unforgeable `LivePreflightProof`
 *    minted solely by the live sandbox adapter or trusted workflow verifier
 *    (never inferred from spoofable stdout text).
 * 2. Simulated mode and live mode are structurally bound to distinct, branded
 *    repository writer types — making it impossible at compile time AND runtime
 *    to pair simulated mode with a real repository writer (or vice versa).
 * 3. Any ticket referencing a parent specification with an empty (or oversized)
 *    body is refused before claiming.
 */
import {
  getDefaultRegistry,
  type HarnessId,
  type HarnessRegistry,
  type Role,
  type VerifiedCapabilitiesConfig,
} from "./harness-registry.ts";
import {
  proofMatchesRoles,
  type LivePreflightProof,
  type LivePreflightProofVerifier,
  type RoleProofBinding,
} from "./live-proof.ts";

declare const SIMULATED_WRITER_BRAND: unique symbol;
declare const LIVE_WRITER_BRAND: unique symbol;

const SIMULATED_WRITERS = new WeakSet<object>();
const LIVE_WRITERS = new WeakSet<object>();

export interface SimulatedRepositoryWriter<TTarget = unknown> {
  readonly writerKind: "simulated";
  readonly target: TTarget;
  readonly [SIMULATED_WRITER_BRAND]: "simulated-writer";
}

export interface LiveRepositoryWriter<TTarget = unknown> {
  readonly writerKind: "live";
  readonly target: TTarget;
  readonly [LIVE_WRITER_BRAND]: "live-writer";
}

export const isSimulatedWriter = (value: unknown): value is SimulatedRepositoryWriter =>
  typeof value === "object" &&
  value !== null &&
  SIMULATED_WRITERS.has(value) &&
  (value as { writerKind?: unknown }).writerKind === "simulated";

export const isLiveWriter = (value: unknown): value is LiveRepositoryWriter =>
  typeof value === "object" &&
  value !== null &&
  LIVE_WRITERS.has(value) &&
  (value as { writerKind?: unknown }).writerKind === "live";

/** Brands an in-memory / simulated repository writer so only simulated runs may accept it. */
export const brandSimulatedWriter = <TTarget>(target: TTarget): SimulatedRepositoryWriter<TTarget> => {
  if (isLiveWriter(target)) {
    throw new Error("Cannot brand a live repository writer as simulated.");
  }
  const wrapped = Object.freeze({
    writerKind: "simulated",
    target,
  }) as SimulatedRepositoryWriter<TTarget>;
  SIMULATED_WRITERS.add(wrapped);
  return wrapped;
};

/** Brands a real repository writer so only live runs may accept it. */
export const brandLiveWriter = <TTarget>(target: TTarget): LiveRepositoryWriter<TTarget> => {
  if (isSimulatedWriter(target)) {
    throw new Error("Cannot brand a simulated repository writer as live.");
  }
  const wrapped = Object.freeze({
    writerKind: "live",
    target,
  }) as LiveRepositoryWriter<TTarget>;
  LIVE_WRITERS.add(wrapped);
  return wrapped;
};

export type RunMode = "simulated" | "live";

export const MAX_PARENT_SPEC_CHARS = 32_000;

export interface ParentSpecification {
  readonly id: string | number;
  readonly title?: string;
  readonly body: string;
}

export type ParentSpecValidation = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Validates a ticket's parent specification before claiming.
 * A ticket with no parent (`null`/`undefined`) is valid; a ticket whose parent
 * exists with an empty/whitespace-only or oversized body is refused.
 */
export const validateParentSpecification = (
  parent: ParentSpecification | null | undefined,
  maxChars = MAX_PARENT_SPEC_CHARS,
): ParentSpecValidation => {
  if (parent === null || parent === undefined) return { ok: true };
  const trimmed = parent.body.trim();
  if (trimmed === "") {
    return {
      ok: false,
      reason: `parent specification ${String(parent.id)} has an empty body and must be populated before claiming`,
    };
  }
  if (trimmed.length > maxChars) {
    return {
      ok: false,
      reason: `parent specification ${String(parent.id)} is ${trimmed.length} characters; the limit is ${maxChars}, and specifications are never truncated`,
    };
  }
  return { ok: true };
};

export type ClaimProbeSource = "simulated" | "live" | "unknown";

export interface ClaimRoleSummary {
  readonly role: Role;
  readonly harness?: HarnessId;
  readonly modelId?: string;
  readonly verified?: boolean;
  readonly status: "pass" | "fail" | "not-run";
  readonly failure?: string;
  readonly detail?: string;
}

export interface ClaimPreflightReport {
  readonly ready: boolean;
  readonly stage: string;
  readonly probeSource: ClaimProbeSource;
  readonly roles: readonly ClaimRoleSummary[];
  readonly liveProof?: LivePreflightProof;
}

interface ClaimRequestBase {
  readonly report: ClaimPreflightReport;
  readonly registry?: HarnessRegistry;
  readonly verifiedCapabilities?: VerifiedCapabilitiesConfig;
  readonly parentSpec?: ParentSpecification | null;
}

export type ClaimRequest =
  | (ClaimRequestBase & {
      readonly mode: "simulated";
      readonly writer: SimulatedRepositoryWriter;
    })
  | (ClaimRequestBase & {
      readonly mode: "live";
      readonly writer: LiveRepositoryWriter;
      readonly verifyLiveProof: LivePreflightProofVerifier;
    });

export type ClaimAuthorisation = { readonly ok: true } | { readonly ok: false; readonly reasons: readonly string[] };

/** Why a preflight that is not ready stopped. Never empty, so a refusal always has a reason. */
export const preflightFailureReasons = (report: ClaimPreflightReport): readonly [string, ...string[]] => {
  const failed = report.roles
    .filter((role) => role.status === "fail")
    .map(
      (role) =>
        `${role.role}: ${role.failure ?? "failed"}${role.detail === undefined ? "" : ` (${role.detail})`}`,
    );
  return [
    `the preflight stopped at "${report.stage}": ${failed.length === 0 ? "no role reported a failure, and no role passed" : failed.join("; ")}`,
  ];
};

export const authoriseClaim = (request: ClaimRequest): ClaimAuthorisation => {
  const reasons: string[] = [];
  const registry = request.registry ?? getDefaultRegistry();
  const requireVerified = request.verifiedCapabilities?.requireVerifiedModels ?? true;

  // 1. Structural runtime guard preventing simulated mode from ever using a live writer (or vice versa).
  if (request.mode === "simulated") {
    if (!isSimulatedWriter(request.writer)) {
      reasons.push("simulated mode requires a branded simulated repository writer and refuses live or unbranded writers");
    }
  } else {
    if (!isLiveWriter(request.writer)) {
      reasons.push("live mode requires a branded live repository writer and refuses simulated or unbranded writers");
    }
  }

  // 2. Refuse empty or oversized parent specifications before claiming.
  const parentCheck = validateParentSpecification(request.parentSpec);
  if (!parentCheck.ok) {
    reasons.push(parentCheck.reason);
  }

  // 3. Preflight must have succeeded.
  if (!request.report.ready) {
    reasons.push(...preflightFailureReasons(request.report));
    return { ok: false, reasons };
  }

  const activeRoles: RoleProofBinding[] = [];
  for (const roleReport of request.report.roles) {
    if (roleReport.harness === undefined || roleReport.modelId === undefined) {
      reasons.push(`${roleReport.role}: missing resolved harness or model assignment in preflight report`);
      continue;
    }
    activeRoles.push({ role: roleReport.role, harness: roleReport.harness, modelId: roleReport.modelId });
    if (requireVerified && roleReport.verified !== true) {
      reasons.push(`${roleReport.role}: model "${roleReport.modelId}" on ${roleReport.harness} is not verified`);
    }
  }

  if (request.mode === "simulated") {
    if (request.report.probeSource !== "simulated") {
      reasons.push("a simulation must use simulated clients; it never calls a live model");
    }
    if (request.report.liveProof !== undefined) {
      reasons.push("simulated mode must not accept a live preflight proof token");
    }
    return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
  }

  // 4. Live claim requires unforgeable live proof minted by the trusted authority.
  if (request.report.probeSource === "simulated") {
    reasons.push("a simulated preflight cannot authorise live work");
  }
  const verifiedClaims = request.verifyLiveProof(request.report.liveProof);
  if (verifiedClaims === undefined) {
    reasons.push("missing, forged, or untrusted live preflight proof token; stdout text alone cannot authorise live claims");
  } else if (!proofMatchesRoles(verifiedClaims, activeRoles)) {
    reasons.push("live preflight proof token roles do not match the resolved roles for this claim");
  }

  // 5. Verify every active harness is enabled and live-supported in data-driven config/registry.
  for (const active of activeRoles) {
    const definition = registry.harnesses[active.harness];
    const override = request.verifiedCapabilities?.harnesses?.[active.harness];
    const enabled = override?.enabled ?? true;
    const liveSupported = override?.liveSupported ?? definition.liveSupported;
    if (!enabled) {
      reasons.push(`${active.role}: harness "${active.harness}" is disabled in verifiedCapabilities`);
    } else if (!liveSupported) {
      reasons.push(`${active.role}: harness "${active.harness}" is not enabled for live execution (liveSupported is false)`);
    }
  }

  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
};
