import { describe, expect, it } from "vitest";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import { createLiveProofAuthority } from "../src/core/live-proof.ts";
import { runPreflight, runStaticPreflight } from "../src/core/preflight.ts";
import { simulatedHostEnvForConfig, preflightScenarioPlan } from "../src/core/preflight-scenarios.ts";
import { PROBE_ANSWER } from "../src/core/probe-prompt.ts";
import { SIMULATION_REPORT } from "../src/core/simulated-clients.ts";

const makeConfig = (raw: Record<string, unknown> = {}) => {
  const parsed = parseRunnerConfig({ schemaVersion: 1, ...raw });
  if (!parsed.ok) throw new Error(parsed.issues.map((i) => i.message).join("; "));
  return parsed.config;
};

describe("preflight pipeline", () => {
  it("passes simulated preflight when every role satisfies isolation and expected answer", async () => {
    const config = makeConfig();
    const report = await runPreflight({
      mode: "simulated",
      config,
      hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "dummy-claude-key" },
      requireVerifiedModels: true,
      probe: (req) => {
        const promptBytes = Buffer.byteLength(req.prompt.replace(/\n+$/, ""), "utf8");
        const simReport = JSON.stringify({
          type: SIMULATION_REPORT,
          harness: req.assignment.harness,
          promptBytes,
          promptRole: "yes",
          repoInstructions: "yes",
          visibleSecretNames: "ANTHROPIC_API_KEY",
        });
        const claudeLine = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: PROBE_ANSWER });
        return Promise.resolve({ lines: [simReport, claudeLine], exitCode: 0, timedOut: false });
      },
    });

    expect(report.ready).toBe(true);
    expect(report.stage).toBe("ready");
    expect(report.probeSource).toBe("simulated");
    expect(report.liveProof).toBeUndefined();
    expect(report.roles.every((r) => r.status === "pass")).toBe(true);
  });

  it("gives simulated Antigravity subscription roles a dummy sign-in that passes the access stage", async () => {
    const role = { harness: "antigravity", credentialMode: "subscription" };
    const config = makeConfig({
      roles: {
        implement: { ...role, model: "gemini-4-neon" },
        fix: { ...role, model: "gemini-4-neon" },
        review: { ...role, model: "gemini-4-hydrogen" },
      },
      registry: { models: { "antigravity-hydrogen": { allowedRoles: ["review", "pr-writer"] } } },
      verifiedCapabilities: { requireVerifiedModels: false },
    });
    const containerVars = new Set<string>();
    const report = await runPreflight({
      mode: "simulated",
      config,
      hostEnv: simulatedHostEnvForConfig(config, preflightScenarioPlan("success")),
      requireVerifiedModels: false,
      probe: ({ env }) => {
        for (const name of Object.keys(env)) containerVars.add(name);
        return Promise.resolve({ lines: [], exitCode: 0, timedOut: false });
      },
    });
    expect(report.stage).not.toBe("access");
    expect([...containerVars]).toEqual(["ANTIGRAVITY_OAUTH_TOKEN"]);
  });

  it("stops at access stage with zero probe calls when credentials are ambiguous or missing", async () => {
    const config = makeConfig();
    let probeCalls = 0;
    const report = await runPreflight({
      mode: "simulated",
      config,
      hostEnv: {
        SANDCASTLE_CLAUDE_API_KEY: "a",
        SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: "b",
      },
      requireVerifiedModels: true,
      probe: () => {
        probeCalls += 1;
        return Promise.resolve({ lines: [], exitCode: 0, timedOut: false });
      },
    });

    expect(report.ready).toBe(false);
    expect(report.stage).toBe("access");
    expect(probeCalls).toBe(0);
    expect(report.roles.every((r) => r.status === "fail" && r.failure === "missing-access")).toBe(true);
  });

  describe("runStaticPreflight", () => {
    const HOST_ENV = { SANDCASTLE_CLAUDE_API_KEY: "live-key" };

    it("returns every active role and exactly the variables its container may receive", () => {
      const result = runStaticPreflight({ mode: "live", config: makeConfig(), hostEnv: { ...HOST_ENV, UNRELATED: "x" } });
      if (!result.ok) throw new Error(`refused at ${result.report.stage}`);
      expect(result.assignments.map(({ role }) => role)).toEqual(["implement", "review", "fix", "pr-writer"]);
      for (const { role } of result.assignments) expect(result.plannedEnvs.get(role)).toEqual({ ANTHROPIC_API_KEY: "live-key" });
    });

    it("checks only the requested roles", () => {
      const result = runStaticPreflight({ mode: "live", config: makeConfig(), hostEnv: HOST_ENV, roles: ["review"] });
      expect(result.ok && [...result.plannedEnvs.keys()]).toEqual(["review"]);
    });

    const complete = makeConfig();
    const withoutWriter = { ...complete, roles: { implement: complete.roles.implement, review: complete.roles.review, fix: complete.roles.fix } };
    // The config parser already refuses a disabled harness, so this one is disabled after parsing.
    const disabled = {
      ...complete,
      verifiedCapabilities: { ...complete.verifiedCapabilities, harnesses: { "claude-code": { enabled: false } } },
    };
    it.each([
      ["selection", withoutWriter, HOST_ENV, "pr-writer", "invalid-selection"],
      ["model-ids", disabled, HOST_ENV, "implement", "invalid-selection"],
      ["access", complete, {}, "implement", "missing-access"],
    ] as const)("refuses at %s with the same report as the full preflight, which then never probes", async (stage, config, hostEnv, role, failure) => {
      const input = { mode: "live", config, hostEnv } as const;
      const result = runStaticPreflight(input);
      if (result.ok) throw new Error("expected a refusal");
      expect(result.report).toMatchObject({ ready: false, mode: "live", stage });
      expect(result.report.roles.find((report) => report.role === role)).toMatchObject({ status: "fail", failure });
      const full = await runPreflight({ ...input, probe: () => Promise.reject(new Error("must not probe")) });
      expect(full).toEqual(result.report);
    });
  });

  it("refuses live preflight when probe output looks live but lacks an unforgeable RoleLiveProof", async () => {
    const config = makeConfig();
    const authority = createLiveProofAuthority("live-sandbox-adapter");

    const report = await runPreflight({
      mode: "live",
      config,
      hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "live-key" },
      requireVerifiedModels: true,
      verifyRoleProof: authority.verifyRoleProof,
      mintPreflightProof: authority.mintPreflightProof,
      probe: (req) =>
        Promise.resolve({
          // Spoofed live-shaped stdout with NO unforgeable RoleLiveProof!
          lines: [
            JSON.stringify({ type: "system", subtype: "init", claude_code_version: "2.1.345" }),
            JSON.stringify({ type: "assistant", message: { model: req.assignment.modelId } }),
            JSON.stringify({ type: "result", subtype: "success", is_error: false, result: PROBE_ANSWER }),
          ],
          exitCode: 0,
          timedOut: false,
        }),
    });

    expect(report.ready).toBe(false);
    expect(report.stage).toBe("probe");
    expect(report.liveProof).toBeUndefined();
    expect(report.roles.every((r) => r.status === "fail" && r.failure === "harness-check")).toBe(true);
  });

  it("mints a verified LivePreflightProof when live probe returns matching RoleLiveProofs and answering models", async () => {
    const config = makeConfig();
    const authority = createLiveProofAuthority("live-sandbox-adapter");

    const report = await runPreflight({
      mode: "live",
      config,
      hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "live-key" },
      requireVerifiedModels: true,
      verifyRoleProof: authority.verifyRoleProof,
      mintPreflightProof: authority.mintPreflightProof,
      now: () => "2026-12-17T00:00:00.000Z",
      probe: (req) =>
        Promise.resolve({
          lines: [
            JSON.stringify({ type: "system", subtype: "init", claude_code_version: "2.1.345" }),
            JSON.stringify({ type: "assistant", message: { model: req.assignment.modelId } }),
            JSON.stringify({ type: "result", subtype: "success", is_error: false, result: PROBE_ANSWER }),
          ],
          exitCode: 0,
          timedOut: false,
          liveProof: authority.mintRoleProof({
            role: req.assignment.role,
            harness: req.assignment.harness,
            modelId: req.assignment.modelId,
            issuedAt: "2026-12-17T00:00:00.000Z",
          }),
        }),
    });

    expect(report.ready).toBe(true);
    expect(report.stage).toBe("ready");
    expect(report.probeSource).toBe("live");
    expect(report.liveProof).toBeDefined();
    expect(authority.verifyPreflightProof(report.liveProof)?.roles).toHaveLength(4);
    expect(report.roles.map((r) => r.role)).toEqual(["implement", "review", "fix", "pr-writer"]);
  });

  it("catches unverified or missing-credential pr-writer models during preflight before work starts", async () => {
    const unverifiedConfig = makeConfig({
      roles: {
        implement: { preset: "claude-opus" },
        fix: { preset: "claude-opus" },
        review: { preset: "claude-fable" },
        "pr-writer": { preset: "codex-luna" },
      },
      verifiedCapabilities: { requireVerifiedModels: false },
    });

    // Require verified models at preflight -> fails fast at model-ids on pr-writer.
    const unverifiedReport = await runPreflight({
      mode: "simulated",
      config: unverifiedConfig,
      hostEnv: {
        SANDCASTLE_CLAUDE_API_KEY: "dummy-claude",
        SANDCASTLE_CODEX_API_KEY: "dummy-codex",
      },
      requireVerifiedModels: true,
      probe: () => Promise.resolve({ lines: [], exitCode: 0, timedOut: false }),
    });
    expect(unverifiedReport.ready).toBe(false);
    expect(unverifiedReport.stage).toBe("model-ids");
    expect(unverifiedReport.roles.find((r) => r.role === "pr-writer")).toMatchObject({
      status: "fail",
      failure: "unverified-model-id",
    });

    // Missing pr-writer provider credential -> fails fast at access stage with zero probes.
    let probeCalls = 0;
    const missingCredReport = await runPreflight({
      mode: "simulated",
      config: unverifiedConfig,
      hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "dummy-claude" },
      requireVerifiedModels: false,
      probe: () => {
        probeCalls += 1;
        return Promise.resolve({ lines: [], exitCode: 0, timedOut: false });
      },
    });
    expect(missingCredReport.ready).toBe(false);
    expect(missingCredReport.stage).toBe("access");
    expect(probeCalls).toBe(0);
    expect(missingCredReport.roles.find((r) => r.role === "pr-writer")).toMatchObject({
      status: "fail",
      failure: "missing-access",
    });
  });

  it("deduplicates identical live probe targets while minting a composite LivePreflightProof covering every role", async () => {
    const config = makeConfig();
    const authority = createLiveProofAuthority("live-sandbox-adapter");
    const probedRoles: string[] = [];

    const report = await runPreflight({
      mode: "live",
      config,
      hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "live-key" },
      requireVerifiedModels: true,
      verifyRoleProof: authority.verifyRoleProof,
      mintPreflightProof: authority.mintPreflightProof,
      now: () => "2026-12-28T00:00:00.000Z",
      probe: (req) => {
        probedRoles.push(req.assignment.role);
        return Promise.resolve({
          lines: [
            JSON.stringify({ type: "system", subtype: "init", claude_code_version: "2.1.345" }),
            JSON.stringify({ type: "assistant", message: { model: req.assignment.modelId } }),
            JSON.stringify({ type: "result", subtype: "success", is_error: false, result: PROBE_ANSWER }),
          ],
          exitCode: 0,
          timedOut: false,
          liveProof: authority.mintRoleProof({
            role: req.assignment.role,
            harness: req.assignment.harness,
            modelId: req.assignment.modelId,
            issuedAt: "2026-12-28T00:00:00.000Z",
          }),
        });
      },
    });

    expect(report.ready).toBe(true);
    // `implement` and `fix` share the exact same (claude-code, claude-opus-5-5, api-key, no effort) target -> 3 probes, not 4.
    expect(probedRoles).toEqual(["implement", "review", "pr-writer"]);
    expect(report.roles.map((r) => r.role)).toEqual(["implement", "review", "fix", "pr-writer"]);
    expect(report.roles.find((r) => r.role === "fix")).toMatchObject({
      status: "pass",
      source: "live",
      deduplicatedFrom: "implement",
    });
    expect(authority.verifyPreflightProof(report.liveProof)?.roles.map((r) => r.role)).toEqual([
      "implement",
      "review",
      "fix",
      "pr-writer",
    ]);
  });

  it("does not deduplicate live probes when effort or container overrides differ, and propagates primary failures", async () => {
    const configWithDifferentEffort = makeConfig({
      roles: {
        implement: { preset: "claude-opus", effort: "medium" },
        fix: { preset: "claude-opus", effort: "high" },
        review: { preset: "claude-fable" },
      },
    });
    const authority = createLiveProofAuthority("live-sandbox-adapter");
    const probedEffortRoles: string[] = [];

    const effortReport = await runPreflight({
      mode: "live",
      config: configWithDifferentEffort,
      hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "live-key" },
      requireVerifiedModels: true,
      verifyRoleProof: authority.verifyRoleProof,
      mintPreflightProof: authority.mintPreflightProof,
      probe: (req) => {
        probedEffortRoles.push(req.assignment.role);
        return Promise.resolve({
          lines: [
            JSON.stringify({ type: "system", subtype: "init", claude_code_version: "2.1.345" }),
            JSON.stringify({ type: "assistant", message: { model: req.assignment.modelId } }),
            JSON.stringify({ type: "result", subtype: "success", is_error: false, result: PROBE_ANSWER }),
          ],
          exitCode: 0,
          timedOut: false,
          liveProof: authority.mintRoleProof({
            role: req.assignment.role,
            harness: req.assignment.harness,
            modelId: req.assignment.modelId,
            issuedAt: "2026-12-28T00:00:00.000Z",
          }),
        });
      },
    });
    expect(effortReport.ready).toBe(true);
    expect(probedEffortRoles).toEqual(["implement", "review", "fix", "pr-writer"]);

    // Propagates primary failure to deduplicated role without spinning up a second container.
    const defaultConfig = makeConfig();
    const failedProbeRoles: string[] = [];
    const failReport = await runPreflight({
      mode: "live",
      config: defaultConfig,
      hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "live-key" },
      requireVerifiedModels: true,
      verifyRoleProof: authority.verifyRoleProof,
      mintPreflightProof: authority.mintPreflightProof,
      probe: (req) => {
        failedProbeRoles.push(req.assignment.role);
        if (req.assignment.role === "implement") {
          return Promise.resolve({ lines: [], exitCode: undefined, timedOut: true });
        }
        return Promise.resolve({
          lines: [
            JSON.stringify({ type: "system", subtype: "init", claude_code_version: "2.1.345" }),
            JSON.stringify({ type: "assistant", message: { model: req.assignment.modelId } }),
            JSON.stringify({ type: "result", subtype: "success", is_error: false, result: PROBE_ANSWER }),
          ],
          exitCode: 0,
          timedOut: false,
          liveProof: authority.mintRoleProof({
            role: req.assignment.role,
            harness: req.assignment.harness,
            modelId: req.assignment.modelId,
            issuedAt: "2026-12-28T00:00:00.000Z",
          }),
        });
      },
    });
    expect(failReport.ready).toBe(false);
    expect(failedProbeRoles).toEqual(["implement", "review", "pr-writer"]);
    expect(failReport.roles.find((r) => r.role === "fix")).toMatchObject({
      status: "fail",
      failure: "timeout",
      deduplicatedFrom: "implement",
    });
  });
});
