import { describe, expect, it } from "vitest";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import { createLiveProofAuthority } from "../src/core/live-proof.ts";
import { runPreflight } from "../src/core/preflight.ts";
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
    expect(authority.verifyPreflightProof(report.liveProof)?.roles).toHaveLength(3);
  });
});
