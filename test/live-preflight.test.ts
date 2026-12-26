import { describe, expect, it } from "vitest";
import {
  createLiveSandboxProbe,
  signWorkflowPreflightAttestation,
  verifyWorkflowPreflightAttestation,
} from "../src/adapters/preflight-probes.ts";
import { authoriseClaim, brandLiveWriter } from "../src/core/claim-gate.ts";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import { getDefaultRegistry } from "../src/core/harness-registry.ts";
import { createLiveProofAuthority } from "../src/core/live-proof.ts";
import { DEFAULT_LIVE_CONFIRMATION, liveStartProblems } from "../src/core/live-preflight.ts";
import { runPreflight } from "../src/core/preflight.ts";
import { PROBE_ANSWER } from "../src/core/probe-prompt.ts";
import type { SandboxRunner } from "../src/core/sandbox-runner.ts";

describe("live preflight start guards and trusted workflow verifier", () => {
  const registry = getDefaultRegistry();

  it("refuses CI live preflight when confirmation, protected default branch, GitHub creds, or foreign provider creds fail", () => {
    const problems = liveStartProblems({
      profile: "ci",
      env: {
        SANDCASTLE_PROVIDER_MODE: "live",
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_REPOSITORY: "example-org/example-repo",
        GITHUB_REF: "refs/heads/feature",
        GITHUB_REF_PROTECTED: "false",
        RUNNER_DEBUG: "1",
        GH_TOKEN: "",
        SANDCASTLE_CODEX_API_KEY: "",
        SANDCASTLE_CLAUDE_API_KEY: "claude-key",
        SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: "claude-sub",
      },
      check: "live",
      expectedRepository: "example-org/example-repo",
      defaultBranch: "trunk",
      requireVerifiedModels: true,
      activeHarnesses: ["claude-code"],
      registry,
      sandboxEnvFile: "GITHUB_TOKEN=\n",
    });

    expect(problems.some((p) => p.includes("workflow_dispatch") || p.includes("protected"))).toBe(true);
    expect(problems.some((p) => p.includes("Debug logging"))).toBe(true);
    expect(problems.some((p) => p.includes(DEFAULT_LIVE_CONFIRMATION))).toBe(true);
    expect(problems.some((p) => p.includes("GH_TOKEN"))).toBe(true);
    expect(problems.some((p) => p.includes("SANDCASTLE_CODEX_API_KEY"))).toBe(true);
    expect(problems.some((p) => p.includes("both set"))).toBe(true);
    expect(problems.some((p) => p.includes("GITHUB_TOKEN"))).toBe(true);
  });

  it("permits clean CI live preflight on any configured default branch (not hardcoded to main)", () => {
    const problems = liveStartProblems({
      profile: "ci",
      env: {
        SANDCASTLE_PROVIDER_MODE: "live",
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REPOSITORY: "example-org/example-repo",
        GITHUB_REF: "refs/heads/trunk",
        GITHUB_REF_PROTECTED: "true",
        SANDCASTLE_LIVE_CONFIRM: DEFAULT_LIVE_CONFIRMATION,
        SANDCASTLE_CLAUDE_API_KEY: "claude-key",
      },
      check: "live",
      expectedRepository: "example-org/example-repo",
      defaultBranch: "trunk",
      requireVerifiedModels: true,
      activeHarnesses: ["claude-code"],
      registry,
      sandboxEnvFile: undefined,
    });
    expect(problems).toEqual([]);
  });

  describe("scheduled CI runs", () => {
    const scheduledEnv = (overrides: Record<string, string | undefined> = {}) => ({
      SANDCASTLE_PROVIDER_MODE: "live",
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "schedule",
      GITHUB_REPOSITORY: "example-org/example-repo",
      GITHUB_REF: "refs/heads/trunk",
      GITHUB_REF_PROTECTED: "true",
      SANDCASTLE_CLAUDE_API_KEY: "claude-key",
      ...overrides,
    });
    const startWith = (env: Record<string, string | undefined>, profile: "ci" | "local" = "ci") =>
      liveStartProblems({
        profile,
        env,
        check: "live",
        defaultBranch: "trunk",
        requireVerifiedModels: false,
        activeHarnesses: ["claude-code"],
        registry,
        sandboxEnvFile: undefined,
      });

    it("permits a scheduled run on the protected default branch without the typed confirmation", () => {
      expect(startWith(scheduledEnv())).toEqual([]);
    });

    it("still refuses a scheduled run off the protected default branch or with debug logging on", () => {
      const unprotected = startWith(scheduledEnv({ GITHUB_REF_PROTECTED: "false" }));
      expect(unprotected.some((p) => p.includes("protected"))).toBe(true);
      const wrongBranch = startWith(scheduledEnv({ GITHUB_REF: "refs/heads/feature" }));
      expect(wrongBranch.some((p) => p.includes("refs/heads/trunk"))).toBe(true);
      const debug = startWith(scheduledEnv({ RUNNER_DEBUG: "1" }));
      expect(debug.some((p) => p.includes("Debug logging"))).toBe(true);
    });

    it("still demands the confirmation for a manual dispatch and for every other event", () => {
      for (const event of ["workflow_dispatch", "push", "pull_request"]) {
        const problems = startWith(scheduledEnv({ GITHUB_EVENT_NAME: event }));
        expect(problems.some((p) => p.includes(DEFAULT_LIVE_CONFIRMATION)), event).toBe(true);
      }
    });

    it("refuses events other than workflow_dispatch and schedule in CI", () => {
      for (const event of ["push", "pull_request", "pull_request_target", "workflow_call"]) {
        const problems = startWith(scheduledEnv({ GITHUB_EVENT_NAME: event, SANDCASTLE_LIVE_CONFIRM: DEFAULT_LIVE_CONFIRMATION }));
        expect(problems.some((p) => p.includes("workflow_dispatch")), event).toBe(true);
      }
    });

    it("never waives the confirmation for a local run that claims to be scheduled", () => {
      const problems = startWith(scheduledEnv(), "local");
      expect(problems.some((p) => p.includes(DEFAULT_LIVE_CONFIRMATION))).toBe(true);
    });

    it("honors allowUnprotectedDefaultBranch for GITHUB_REF_PROTECTED while still enforcing GITHUB_REF, events, and RUNNER_DEBUG", () => {
      const startOptedIn = (env: Record<string, string | undefined>) =>
        liveStartProblems({
          profile: "ci",
          env,
          check: "live",
          defaultBranch: "trunk",
          allowUnprotectedDefaultBranch: true,
          requireVerifiedModels: false,
          activeHarnesses: ["claude-code"],
          registry,
          sandboxEnvFile: undefined,
        });

      expect(startOptedIn(scheduledEnv({ GITHUB_REF_PROTECTED: "false" }))).toEqual([]);

      const wrongBranch = startOptedIn(scheduledEnv({ GITHUB_REF_PROTECTED: "false", GITHUB_REF: "refs/heads/feature" }));
      expect(wrongBranch.some((p) => p.includes("refs/heads/trunk"))).toBe(true);

      const prEvent = startOptedIn(
        scheduledEnv({
          GITHUB_REF_PROTECTED: "false",
          GITHUB_EVENT_NAME: "pull_request",
          SANDCASTLE_LIVE_CONFIRM: DEFAULT_LIVE_CONFIRMATION,
        }),
      );
      expect(prEvent.some((p) => p.includes("workflow_dispatch"))).toBe(true);

      const debugOn = startOptedIn(scheduledEnv({ GITHUB_REF_PROTECTED: "false", RUNNER_DEBUG: "1" }));
      expect(debugOn.some((p) => p.includes("Debug logging"))).toBe(true);

      // Even when defaultBranch is omitted or blank, CI live preflight still enforces refs/heads/main.
      for (const defaultBranch of [undefined, "", "   "] as const) {
        const omittedBranchProblems = liveStartProblems({
          profile: "ci",
          env: scheduledEnv({ GITHUB_REF_PROTECTED: "false", GITHUB_REF: "refs/heads/evil" }),
          check: "live",
          ...(defaultBranch !== undefined ? { defaultBranch } : {}),
          allowUnprotectedDefaultBranch: true,
          requireVerifiedModels: false,
          activeHarnesses: ["claude-code"],
          registry,
          sandboxEnvFile: undefined,
        });
        expect(omittedBranchProblems.some((p) => p.includes("refs/heads/main"))).toBe(true);
      }
    });
  });

  it("refuses a custom registry credential listed in .sandcastle/.env (STD-12)", () => {
    const customRegistry = {
      ...registry,
      harnesses: {
        ...registry.harnesses,
        opencode: {
          ...registry.harnesses.opencode,
          credentials: { "api-key": { hostEnvVar: "MY_CUSTOM_PROVIDER_VAR", containerEnvVar: "MY_CUSTOM_CONTAINER_VAR" } },
        },
      },
    };
    const leaked = liveStartProblems({
      profile: "local",
      env: { SANDCASTLE_LIVE_CONFIRM: DEFAULT_LIVE_CONFIRMATION, MY_CUSTOM_PROVIDER_VAR: "key" },
      check: "live",
      requireVerifiedModels: false,
      activeHarnesses: ["opencode"],
      registry: customRegistry,
      sandboxEnvFile: "MY_CUSTOM_PROVIDER_VAR=\n",
    });
    expect(leaked.some((p) => p.includes("MY_CUSTOM_PROVIDER_VAR") && p.includes(".sandcastle/.env"))).toBe(true);
  });

  it("permits clean local live preflight without GitHub Actions vars while still blocking GitHub tokens and dual credentials", () => {
    const clean = liveStartProblems({
      profile: "local",
      env: {
        SANDCASTLE_PROVIDER_MODE: "live",
        SANDCASTLE_LIVE_CONFIRM: DEFAULT_LIVE_CONFIRMATION,
        SANDCASTLE_OPENROUTER_API_KEY: "openrouter-key",
      },
      check: "live",
      requireVerifiedModels: false,
      activeHarnesses: ["opencode"],
      registry,
      sandboxEnvFile: undefined,
    });
    expect(clean).toEqual([]);

    const withGhToken = liveStartProblems({
      profile: "local",
      env: {
        SANDCASTLE_PROVIDER_MODE: "live",
        SANDCASTLE_LIVE_CONFIRM: DEFAULT_LIVE_CONFIRMATION,
        SANDCASTLE_OPENROUTER_API_KEY: "openrouter-key",
        GH_TOKEN: "",
      },
      check: "live",
      requireVerifiedModels: false,
      activeHarnesses: ["opencode"],
      registry,
      sandboxEnvFile: undefined,
    });
    expect(withGhToken.some((p) => p.includes("GH_TOKEN"))).toBe(true);
  });

  it("mints an unforgeable LivePreflightProof from a validly signed workflow attestation and rejects tampering", () => {
    const authority = createLiveProofAuthority("trusted-workflow-verifier");
    const secret = "hmac-signing-key-for-test-only";
    const payload = {
      repository: "example-org/example-repo",
      commitSha: "a".repeat(40),
      issuedAt: "2026-12-17T00:00:00.000Z",
      roles: [
        { role: "implement" as const, harness: "claude-code" as const, modelId: "claude-opus-5-5" },
        { role: "review" as const, harness: "claude-code" as const, modelId: "claude-fable-5-2" },
        { role: "fix" as const, harness: "claude-code" as const, modelId: "claude-opus-5-5" },
      ],
    };

    const signed = signWorkflowPreflightAttestation(payload, secret);
    const verified = verifyWorkflowPreflightAttestation(signed, secret, authority);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(authority.verifyPreflightProof(verified.proof)?.repository).toBe("example-org/example-repo");
    }

    const tampered = { ...signed, payload: { ...signed.payload, commitSha: "b".repeat(40) } };
    expect(verifyWorkflowPreflightAttestation(tampered, secret, authority).ok).toBe(false);
    expect(verifyWorkflowPreflightAttestation(signed, "wrong-secret", authority).ok).toBe(false);
  });

  it("mints RoleLiveProof only on clean live sandbox runs and authorises live claims end-to-end", async () => {
    const parsed = parseRunnerConfig({ schemaVersion: 1 });
    if (!parsed.ok) throw new Error("unexpected config error");
    const authority = createLiveProofAuthority("live-sandbox-adapter");

    const okRunner: SandboxRunner = {
      runtime: "docker",
      run: (req) =>
        Promise.resolve({
          outcome: "succeeded",
          lines: [
            JSON.stringify({ type: "system", subtype: "init", claude_code_version: "2.1.345" }),
            JSON.stringify({
              type: "assistant",
              message: { model: req.agent.kind === "harness" ? req.agent.modelId : "" },
            }),
            JSON.stringify({ type: "result", subtype: "success", is_error: false, result: PROBE_ANSWER }),
          ],
          exitCode: 0,
          timedOut: false,
          sandboxFailed: false,
          timings: { setupMs: 1, executionMs: 1, teardownMs: 1 },
          teardown: { status: "clean" },
          diagnostics: [],
        }),
    };

    const liveProbe = createLiveSandboxProbe({
      repoDir: "/tmp/repo",
      config: parsed.config,
      runner: okRunner,
      branchPrefix: "sandcastle-live/test",
      authority,
    });

    const report = await runPreflight({
      mode: "live",
      config: parsed.config,
      hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "live-key" },
      probe: liveProbe,
      requireVerifiedModels: true,
      verifyRoleProof: authority.verifyRoleProof,
      mintPreflightProof: authority.mintPreflightProof,
    });

    expect(report.ready).toBe(true);
    expect(report.liveProof).toBeDefined();

    const claim = authoriseClaim({
      mode: "live",
      writer: brandLiveWriter({ kind: "github" }),
      report,
      verifyLiveProof: authority.verifyPreflightProof,
      registry: parsed.config.registry,
    });
    expect(claim).toEqual({ ok: true });

    // If sandbox teardown fails, createLiveSandboxProbe must NOT mint a RoleLiveProof.
    const failedTeardownRunner: SandboxRunner = {
      runtime: "docker",
      run: () =>
        Promise.resolve({
          outcome: "succeeded",
          lines: [JSON.stringify({ type: "result", subtype: "success", is_error: false, result: PROBE_ANSWER })],
          exitCode: 0,
          timedOut: false,
          sandboxFailed: true,
          timings: { setupMs: 1, executionMs: 1, teardownMs: 1 },
          teardown: { status: "failed", error: "leftover container", fallbackCleanup: "clean" },
          diagnostics: ["Teardown failed: leftover container"],
          error: "Teardown failed: leftover container",
        }),
    };

    const failingProbe = createLiveSandboxProbe({
      repoDir: "/tmp/repo",
      config: parsed.config,
      runner: failedTeardownRunner,
      branchPrefix: "sandcastle-live/fail",
      authority,
    });
    const failedReport = await runPreflight({
      mode: "live",
      config: parsed.config,
      hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "live-key" },
      probe: failingProbe,
      requireVerifiedModels: true,
      verifyRoleProof: authority.verifyRoleProof,
      mintPreflightProof: authority.mintPreflightProof,
    });
    expect(failedReport.ready).toBe(false);
    expect(failedReport.liveProof).toBeUndefined();
    expect(failedReport.roles.every((r) => r.failure === "sandbox-failure")).toBe(true);
  });
});
