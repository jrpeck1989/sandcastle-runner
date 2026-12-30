import { describe, expect, it } from "vitest";
import {
  clampContainerResources,
  DEFAULT_CONTAINER_RESOURCES,
  parseRunnerConfig,
  validateConfigPath,
} from "../src/core/config-schema.ts";
import { getDefaultRegistry } from "../src/core/harness-registry.ts";

describe("public config schema validation", () => {
  it("resolves a minimal config with engineering-grade container defaults and distinct reviewer", () => {
    const result = parseRunnerConfig({ schemaVersion: 1 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.config.schemaVersion).toBe(1);
    expect(result.config.requireDistinctReviewer).toBe(true);
    expect(result.config.allowUnprotectedDefaultBranch).toBe(false);
    expect(result.config.maxFixCycles).toBe(3);
    expect(result.config.maxReviewParseRetries).toBe(2);
    expect(result.config.prCopyMode).toBe("llm");
    expect(result.config.container.runtime).toBe("docker");
    expect(result.config.container.resources).toEqual(DEFAULT_CONTAINER_RESOURCES);
    expect(result.config.container.resources).toEqual({ memory: "4g", cpus: 4, pidsLimit: 512 });
    expect(result.config.container.mounts).toEqual([]);
    expect(result.config.container.egress).toEqual({ profile: "provider-only", allowedHosts: [] });
    expect(result.config.verifiedCapabilities.requireVerifiedModels).toBe(true);
    expect(result.config.roles.implement.modelId).toBe("claude-opus-5-5");
    expect(result.config.roles.review.modelId).toBe("claude-fable-5-2");
    expect(result.config.roles["pr-writer"]?.harness).toBe("claude-code");
    expect(result.config.roles["pr-writer"]?.modelId).toBe("claude-haiku-5-5");
    expect(result.config.roles["pr-writer"]?.credentialMode).toBe("api-key");

    const deterministicOptOut = parseRunnerConfig({ schemaVersion: 1, prCopyMode: "deterministic" });
    expect(deterministicOptOut.ok).toBe(true);
    if (deterministicOptOut.ok) {
      expect(deterministicOptOut.config.prCopyMode).toBe("deterministic");
      expect(deterministicOptOut.config.roles["pr-writer"]).toBeUndefined();
    }
  });

  it("supports rich per-role overrides, custom registry presets, mounts, custom egress, tracker, stack, notifier, and bookend", () => {
    const result = parseRunnerConfig({
      schemaVersion: 1,
      prCopyMode: "llm",
      maxFixCycles: 2,
      registry: {
        models: {
          "openrouter-deepseek-verified": {
            label: "DeepSeek V4.1",
            harness: "opencode",
            modelId: "openrouter/deepseek/deepseek-v4.1-flash-1017",
            verified: true,
            allowedRoles: ["implement", "fix"],
          },
        },
      },
      roles: {
        implement: {
          preset: "openrouter-deepseek-verified",
          effort: "medium",
          credentialMode: "api-key",
          limits: { timeoutMs: 1_800_000, maxTurns: 150, maxBudgetUsd: 12 },
          container: {
            resources: { memory: "8g", cpus: 4, pidsLimit: 1024 },
          },
        },
        fix: {
          preset: "openrouter-deepseek-verified",
        },
        review: {
          harness: "claude-code",
          model: "claude-fable-5-2",
          effort: "high",
          credentialMode: "subscription",
        },
        "pr-writer": {
          preset: "claude-haiku",
          credentialMode: "api-key",
        },
      },
      container: {
        runtime: "podman",
        image: "ghcr.io/example/runner:latest",
        resources: { memory: "6g", cpus: 3, pidsLimit: 768 },
        mounts: [{ source: "./cache", target: "/workspace-cache" }],
        egress: { profile: "custom", allowedHosts: ["openrouter.ai", "api.anthropic.com"] },
      },
      checks: { command: "npm run check", timeoutMs: 300_000 },
      tracker: { type: "linear", teamKey: "ENG", labelPrefix: "runner:" },
      stack: { mode: "branch", maxStacks: 2, maxPullsPerStack: 4, autoDrain: false },
      notifier: {
        targets: [
          { type: "github-summary" },
          { type: "webhook", url: "https://hooks.example.com/runner" },
        ],
      },
      bookend: {
        enabled: true,
        beginCommand: "ledger-cli begin",
        endCommand: "ledger-cli end",
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.config.container.runtime).toBe("podman");
    expect(result.config.container.resources).toEqual({ memory: "6g", cpus: 3, pidsLimit: 768 });
    expect(result.config.container.mounts).toEqual([{ source: "./cache", target: "/workspace-cache", readOnly: true }]);
    expect(result.config.roles.implement.harness).toBe("opencode");
    expect(result.config.roles.implement.limits.maxBudgetUsd).toBe(12);
    expect(result.config.roleContainers.implement?.resources).toEqual({ memory: "8g", cpus: 4, pidsLimit: 1024 });
    expect(result.config.roles["pr-writer"]?.modelId).toBe("claude-haiku-5-5");
    expect(result.config.tracker.type).toBe("linear");
    expect(result.config.bookend).toEqual({
      enabled: true,
      beginCommand: "ledger-cli begin",
      endCommand: "ledger-cli end",
    });
  });

  it("validates allowUnprotectedDefaultBranch boolean opt-out (defaults to false)", () => {
    const enabled = parseRunnerConfig({ schemaVersion: 1, allowUnprotectedDefaultBranch: true });
    expect(enabled.ok).toBe(true);
    if (enabled.ok) {
      expect(enabled.config.allowUnprotectedDefaultBranch).toBe(true);
    }

    const disabled = parseRunnerConfig({ schemaVersion: 1, allowUnprotectedDefaultBranch: false });
    expect(disabled.ok).toBe(true);
    if (disabled.ok) {
      expect(disabled.config.allowUnprotectedDefaultBranch).toBe(false);
    }

    const invalid = parseRunnerConfig({ schemaVersion: 1, allowUnprotectedDefaultBranch: "true" });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "CONFIG_INVALID_TYPE",
            path: "allowUnprotectedDefaultBranch",
          }),
        ]),
      );
    }
  });

  it("rejects unknown top-level keys and unsupported schema versions with clear reason codes", () => {
    const result = parseRunnerConfig({
      schemaVersion: 2,
      requireDistinctReview: false,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["CONFIG_UNSUPPORTED_SCHEMA_VERSION", "CONFIG_UNKNOWN_KEY"]),
    );
  });

  it("rejects invalid container resource limits, duplicate/unsafe mounts, and conflicting egress profiles", () => {
    const result = parseRunnerConfig({
      schemaVersion: 1,
      container: {
        resources: { memory: "64m", cpus: 0, pidsLimit: 10 },
        mounts: [
          { source: "./a", target: "/data", readOnly: true },
          { source: "./b", target: "/data", readOnly: true },
          { source: "/var/run/docker.sock", target: "/var/run/docker.sock", readOnly: true },
          { source: "./c", target: "relative/path", readOnly: true },
        ],
        egress: { profile: "none", allowedHosts: ["api.anthropic.com"] },
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    const codes = result.issues.map((issue) => issue.code);
    expect(codes).toContain("CONFIG_INVALID_MEMORY_LIMIT");
    expect(codes).toContain("CONFIG_INVALID_VALUE");
    expect(codes).toContain("CONFIG_MOUNT_TARGET_CONFLICT");
    expect(codes).toContain("CONFIG_FORBIDDEN_MOUNT");
    expect(codes).toContain("CONFIG_INVALID_MOUNT");
    expect(codes).toContain("CONFIG_EGRESS_CONFLICT");
  });

  it("rejects custom egress without allowedHosts and enabled bookend without commands", () => {
    const result = parseRunnerConfig({
      schemaVersion: 1,
      container: {
        egress: { profile: "custom", allowedHosts: [] },
      },
      bookend: {
        enabled: true,
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["CONFIG_EGRESS_CONFLICT", "CONFIG_BOOKEND_CONFLICT"]),
    );
  });

  it("enforces distinct reviewer across config roles and respects verifiedCapabilities", () => {
    const sameModelResult = parseRunnerConfig({
      schemaVersion: 1,
      roles: {
        implement: { harness: "claude-code", model: "claude-opus-5-5" },
        fix: { harness: "claude-code", model: "claude-opus-5-5" },
        review: { harness: "claude-code", model: "claude-opus-5-5[1m]" },
      },
    });
    expect(sameModelResult.ok).toBe(false);
    if (!sameModelResult.ok) {
      expect(sameModelResult.issues.map((issue) => issue.code)).toContain("CONFIG_REVIEWER_NOT_DISTINCT");
    }

    const disabledHarnessResult = parseRunnerConfig({
      schemaVersion: 1,
      verifiedCapabilities: {
        harnesses: {
          "claude-code": { enabled: false },
        },
      },
    });
    expect(disabledHarnessResult.ok).toBe(false);
    if (!disabledHarnessResult.ok) {
      expect(disabledHarnessResult.issues.map((issue) => issue.code)).toContain("CONFIG_HARNESS_DISABLED");
    }
  });

  it("rejects config paths located inside .factory/ governance directories or traversing outside rootDir", () => {
    const forbidden = validateConfigPath("/repo/.factory/sandcastle-runner.config.json", "/repo");
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) {
      expect(forbidden.issue.code).toBe("CONFIG_FORBIDDEN_PATH");
    }
    expect(validateConfigPath("/repo/sandcastle-runner.config.json", "/repo")).toEqual({ ok: true });
    expect(validateConfigPath("/repo/.sandcastle-runner.json", "/repo")).toEqual({ ok: true });
    expect(validateConfigPath("sandcastle-runner.config.json", "/repo")).toEqual({ ok: true });

    // Path traversal & external absolute paths must be rejected (STD-5)
    expect(validateConfigPath("../outside.json", "/repo").ok).toBe(false);
    expect(validateConfigPath("sub/../../outside.json", "/repo").ok).toBe(false);
    expect(validateConfigPath("/etc/passwd", "/repo").ok).toBe(false);
    expect(validateConfigPath("/repo2/sandcastle-runner.config.json", "/repo").ok).toBe(false);
    expect(validateConfigPath("/etc/passwd").ok).toBe(false);
    expect(validateConfigPath("../outside.json").ok).toBe(false);
  });

  it("blocks GitHub tokens, FACTORY_* App keys, and custom provider credentials in forwarded env config (STD-4)", () => {
    const baseRegistry = getDefaultRegistry();
    const customRegistry = {
      ...baseRegistry,
      harnesses: {
        ...baseRegistry.harnesses,
        opencode: {
          ...baseRegistry.harnesses.opencode,
          credentials: {
            "api-key": {
              hostEnvVar: "CUSTOM_MY_HARNESS_KEY",
              containerEnvVar: "OPENROUTER_API_KEY",
            },
          },
        },
      },
    };
    for (const secretKey of [
      "GITHUB_PUBLISH_TOKEN",
      "GITHUB_REPORT_TOKEN",
      "GITHUB_CHECKS_TOKEN",
      "GH_CUSTOM_TOKEN",
      "FACTORY_APP_CLIENT_ID",
      "FACTORY_APP_PRIVATE_KEY",
      "FACTORY_REVIEW_APP_PRIVATE_KEY",
      "CUSTOM_MY_HARNESS_KEY",
    ]) {
      const webhookRes = parseRunnerConfig(
        {
          schemaVersion: 1,
          notifier: {
            targets: [{ type: "webhook", url: "https://hooks.example.com/a", headerEnv: { "X-Token": secretKey } }],
          },
        },
        customRegistry,
      );
      expect(webhookRes.ok, `webhook headerEnv should reject ${secretKey}`).toBe(false);

      const bookendRes = parseRunnerConfig(
        {
          schemaVersion: 1,
          bookend: {
            enabled: true,
            beginCommand: "echo hi",
            env: [secretKey],
          },
        },
        customRegistry,
      );
      expect(bookendRes.ok, `bookend.env should reject ${secretKey}`).toBe(false);
    }
  });

  it("rejects absolute paths and .. traversal in notifier.targets[].file (STD-5)", () => {
    for (const badFile of ["/etc/evil.log", "../evil.log", "logs/../../evil.log"]) {
      const res = parseRunnerConfig({
        schemaVersion: 1,
        notifier: { targets: [{ type: "local", file: badFile }] },
      });
      expect(res.ok, `notifier file "${badFile}" should be rejected`).toBe(false);
      if (!res.ok) {
        expect(res.issues.some((issue) => issue.path === "notifier.targets[0].file")).toBe(true);
      }
    }
  });
});

describe("optional github-native stack limits", () => {
  it("accepts both limits and leaves them out when unset", () => {
    const set = parseRunnerConfig({ schemaVersion: 1, stack: { mode: "github-native", maxChangeRequestFixCycles: 3, maxTicketsPerDrain: 25 } });
    expect(set.ok && set.config.stack).toEqual({
      mode: "github-native", maxStacks: 3, maxPullsPerStack: 5, autoDrain: false, maxChangeRequestFixCycles: 3, maxTicketsPerDrain: 25,
    });
    const unset = parseRunnerConfig({ schemaVersion: 1, stack: {} });
    expect(unset.ok && unset.config.stack).toEqual({ mode: "branch", maxStacks: 3, maxPullsPerStack: 5, autoDrain: false });
  });

  it.each([
    ["maxChangeRequestFixCycles", 0],
    ["maxChangeRequestFixCycles", 11],
    ["maxTicketsPerDrain", 101],
    ["maxTicketsPerDrain", "10"],
  ])("rejects stack.%s = %j", (key, value) => {
    const parsed = parseRunnerConfig({ schemaVersion: 1, stack: { [key]: value } });
    expect(parsed.ok ? [] : parsed.issues.map((issue) => issue.path)).toEqual([`stack.${key}`]);
  });
});

describe("clampContainerResources", () => {
  it("caps cpus when requested cpus exceed host availableCpus while preserving other fields", () => {
    const clamped = clampContainerResources({ memory: "8g", cpus: 4, pidsLimit: 1024 }, 2);
    expect(clamped).toEqual({ memory: "8g", cpus: 2, pidsLimit: 1024 });

    const fractional = clampContainerResources(DEFAULT_CONTAINER_RESOURCES, 0.5);
    expect(fractional).toEqual({ memory: "4g", cpus: 0.5, pidsLimit: 512 });
  });

  it("returns the original resources unchanged when cpus are within host availableCpus", () => {
    const exact = { memory: "4g", cpus: 4, pidsLimit: 512 };
    expect(clampContainerResources(exact, 4)).toBe(exact);

    const below = { memory: "4g", cpus: 2, pidsLimit: 512 };
    expect(clampContainerResources(below, 8)).toBe(below);
  });

  it.each([0, -2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "returns the original resources unchanged when availableCpus is non-positive or non-finite (%s)",
    (availableCpus) => {
      const resources = { memory: "4g", cpus: 4, pidsLimit: 512 };
      expect(clampContainerResources(resources, availableCpus)).toBe(resources);
    },
  );
});
