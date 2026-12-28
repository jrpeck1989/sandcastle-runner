/**
 * Preflight probe adapters (simulated process, simulated sandbox, live sandbox)
 * and trusted workflow attestation verifier.
 *
 * Security invariant: ONLY `createLiveSandboxProbe` and
 * `verifyWorkflowPreflightAttestation` mint live proof tokens, and they do so
 * strictly through a caller-owned `LiveProofAuthority`. Simulated probes never
 * hold a mint capability and never attach a `liveProof`.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { ResolvedRunnerConfig } from "../core/config-schema.ts";
import type { Role } from "../core/harness-registry.ts";
import type {
  LivePreflightProof,
  LiveProofAuthority,
  RoleProofBinding,
} from "../core/live-proof.ts";
import type { ProbeFn, ProbeRequest } from "../core/preflight.ts";
import { PROBE_ANSWER } from "../core/probe-prompt.ts";
import type { ProbeRun } from "../core/provider-result.ts";
import { buildSandboxSpec } from "../core/sandbox-policy.ts";
import type { SandboxRunner } from "../core/sandbox-runner.ts";
import { simulatedClientCommand, type SimulationBehaviour } from "../core/simulated-clients.ts";
import { runProcess } from "./process-run.ts";

const SETUP_MS = 5 * 60_000;
const TEARDOWN_MS = 60_000;

export interface SimulatedProcessProbeOptions {
  readonly repoDir: string;
  readonly behaviours?: Readonly<Partial<Record<Role, SimulationBehaviour>>>;
}

/** Runs simulated harness probes as local child processes with a cleared environment (no live proof minted). */
export const createSimulatedProcessProbe = (options: SimulatedProcessProbeOptions): ProbeFn => {
  return async (request: ProbeRequest): Promise<ProbeRun> => {
    const behaviour = options.behaviours?.[request.assignment.role] ?? "ok";
    const agent = simulatedClientCommand({
      harness: request.assignment.harness,
      role: request.assignment.role,
      modelId: request.assignment.modelId,
      behaviour,
      answer: PROBE_ANSWER,
      env: request.env,
    });
    const result = await runProcess({
      cwd: options.repoDir,
      command: agent.command,
      stdin: request.prompt,
      env: agent.env,
      timeoutMs: request.limits.timeoutMs,
    });
    return {
      lines: result.lines,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      ...(result.error !== undefined ? { error: result.error } : {}),
    };
  };
};

export interface SimulatedSandboxProbeOptions {
  readonly repoDir: string;
  readonly config: ResolvedRunnerConfig;
  readonly runner: SandboxRunner;
  readonly branchPrefix: string;
  readonly behaviours?: Readonly<Partial<Record<Role, SimulationBehaviour>>>;
  readonly logDir?: string;
  readonly onLog?: (line: string) => void;
}

/** Runs simulated harness probes inside hardened Sandcastle containers (no live proof minted). */
export const createSimulatedSandboxProbe = (options: SimulatedSandboxProbeOptions): ProbeFn => {
  return async (request: ProbeRequest): Promise<ProbeRun> => {
    const { assignment } = request;
    const behaviour = options.behaviours?.[assignment.role] ?? "ok";
    const built = buildSandboxSpec({
      config: options.config,
      role: assignment.role,
      runtime: options.runner.runtime,
      env: request.env,
      credentialPolicy: {
        kind: "harness",
        harness: assignment.harness,
        credentialMode: assignment.credentialMode,
      },
    });
    if (!built.ok) {
      return {
        lines: [],
        exitCode: undefined,
        timedOut: false,
        sandboxFailed: true,
        error: built.problems.join(" "),
      };
    }

    const agent = simulatedClientCommand({
      harness: assignment.harness,
      role: assignment.role,
      modelId: assignment.modelId,
      behaviour,
      answer: PROBE_ANSWER,
      env: request.env,
    });

    const result = await options.runner.run({
      repoDir: options.repoDir,
      branch: `${options.branchPrefix}-${assignment.role}`,
      spec: built.spec,
      setupHooks: ["git --version"],
      agent,
      prompt: request.prompt,
      limits: { setupMs: SETUP_MS, taskMs: request.limits.timeoutMs, teardownMs: TEARDOWN_MS },
      ...(options.logDir !== undefined ? { logPath: join(options.logDir, `preflight-${assignment.role}.log`) } : {}),
      ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
    });

    return {
      lines: result.lines,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      sandboxFailed: result.sandboxFailed,
      ...(result.error !== undefined ? { error: result.error } : {}),
    };
  };
};

export interface LiveSandboxProbeOptions {
  readonly repoDir: string;
  readonly config: ResolvedRunnerConfig;
  readonly runner: SandboxRunner;
  readonly branchPrefix: string;
  readonly authority: LiveProofAuthority;
  readonly logDir?: string;
  readonly onLine?: (role: Role, line: string) => void;
  readonly onLog?: (line: string) => void;
  readonly now?: () => string;
}

/**
 * Runs real harness probes inside hardened Sandcastle containers and mints an
 * opaque `RoleLiveProof` via `authority` ONLY when the live sandbox executed
 * without sandbox failure.
 */
export const createLiveSandboxProbe = (options: LiveSandboxProbeOptions): ProbeFn => {
  return async (request: ProbeRequest): Promise<ProbeRun> => {
    const { assignment } = request;
    const built = buildSandboxSpec({
      config: options.config,
      role: assignment.role,
      runtime: options.runner.runtime,
      env: request.env,
      credentialPolicy: {
        kind: "harness",
        harness: assignment.harness,
        credentialMode: assignment.credentialMode,
      },
    });
    if (!built.ok) {
      return {
        lines: [],
        exitCode: undefined,
        timedOut: false,
        sandboxFailed: true,
        error: built.problems.join(" "),
      };
    }

    const result = await options.runner.run({
      repoDir: options.repoDir,
      branch: `${options.branchPrefix}-${assignment.role}`,
      spec: built.spec,
      setupHooks: ["git --version"],
      agent: {
        kind: "harness",
        harness: assignment.harness,
        modelId: assignment.modelId,
        ...(assignment.effort !== undefined ? { effort: assignment.effort } : {}),
        mode: "probe",
        limits: request.limits,
        env: request.env,
      },
      prompt: request.prompt,
      limits: { setupMs: SETUP_MS, taskMs: request.limits.timeoutMs, teardownMs: TEARDOWN_MS },
      ...(options.logDir !== undefined ? { logPath: join(options.logDir, `live-preflight-${assignment.role}.log`) } : {}),
      ...(options.onLine !== undefined ? { onLine: (line) => options.onLine?.(assignment.role, line) } : {}),
      ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
    });

    const liveProof =
      !result.sandboxFailed && !result.timedOut
        ? options.authority.mintRoleProof({
            role: assignment.role,
            harness: assignment.harness,
            modelId: assignment.modelId,
            issuedAt: (options.now ?? (() => new Date().toISOString()))(),
          })
        : undefined;

    return {
      lines: result.lines,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      sandboxFailed: result.sandboxFailed,
      ...(result.error !== undefined ? { error: result.error } : {}),
      ...(liveProof !== undefined ? { liveProof } : {}),
    };
  };
};

export interface WorkflowPreflightAttestationPayload {
  readonly repository: string;
  readonly commitSha: string;
  readonly issuedAt: string;
  readonly roles: readonly RoleProofBinding[];
}

export interface SignedWorkflowPreflightAttestation {
  readonly payload: WorkflowPreflightAttestationPayload;
  readonly signatureHex: string;
}

const canonicalPayload = (payload: WorkflowPreflightAttestationPayload): string =>
  JSON.stringify({
    repository: payload.repository,
    commitSha: payload.commitSha,
    issuedAt: payload.issuedAt,
    roles: payload.roles.map((r) => ({ role: r.role, harness: r.harness, modelId: r.modelId })),
  });

/** Signs a trusted workflow preflight attestation with HMAC-SHA256. */
export const signWorkflowPreflightAttestation = (
  payload: WorkflowPreflightAttestationPayload,
  signingSecret: string,
): SignedWorkflowPreflightAttestation => ({
  payload,
  signatureHex: createHmac("sha256", signingSecret).update(canonicalPayload(payload)).digest("hex"),
});

export type WorkflowAttestationVerification =
  | { readonly ok: true; readonly proof: LivePreflightProof }
  | { readonly ok: false; readonly reason: string };

/**
 * Verifies a signed workflow preflight attestation using constant-time HMAC
 * comparison and mints an unforgeable `LivePreflightProof` via `authority`.
 */
export const verifyWorkflowPreflightAttestation = (
  attestation: SignedWorkflowPreflightAttestation,
  signingSecret: string,
  authority: LiveProofAuthority,
): WorkflowAttestationVerification => {
  if (signingSecret.trim() === "") {
    return { ok: false, reason: "workflow attestation signing secret is empty" };
  }
  const expectedHex = createHmac("sha256", signingSecret)
    .update(canonicalPayload(attestation.payload))
    .digest("hex");
  const actualBuf = Buffer.from(attestation.signatureHex, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: "workflow preflight attestation signature verification failed" };
  }
  const proof = authority.mintPreflightProof({
    issuedAt: attestation.payload.issuedAt,
    roles: attestation.payload.roles,
    repository: attestation.payload.repository,
    commitSha: attestation.payload.commitSha,
  });
  return { ok: true, proof };
};
