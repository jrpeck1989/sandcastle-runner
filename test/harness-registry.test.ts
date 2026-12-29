import { describe, expect, it } from "vitest";
import {
  applyRegistryOverrides,
  canonicalUnderlyingModel,
  egressHostsFor,
  getDefaultRegistry,
  HARNESS_IDS,
  matchesRequestedModel,
  parseRegistry,
  resolveRoleAssignments,
  sameUnderlyingModel,
  type HarnessOverride,
} from "../src/core/harness-registry.ts";

describe("data-driven harness and model registry", () => {
  it("loads the default versioned registry with all four first-class harnesses and presets", () => {
    const registry = getDefaultRegistry();
    expect(registry.registryVersion).toBe(1);
    expect(Object.keys(registry.harnesses).sort()).toEqual([...HARNESS_IDS].sort());

    expect(registry.harnesses["claude-code"].supportedCredentialModes).toEqual(["subscription", "api-key"]);
    expect(registry.harnesses.codex.supportedCredentialModes).toEqual(["subscription", "api-key"]);
    expect(registry.harnesses.antigravity).toMatchObject({
      supportedCredentialModes: ["subscription", "api-key"],
      defaultCredentialMode: "api-key",
      credentials: {
        subscription: { containerEnvVar: "ANTIGRAVITY_OAUTH_TOKEN", hostEnvVar: "SANDCASTLE_ANTIGRAVITY_SUBSCRIPTION_TOKEN" },
      },
    });
    expect(registry.harnesses.opencode.supportedCredentialModes).toEqual(["api-key"]);
    expect(registry.harnesses.opencode.supportedCredentialModes).toEqual(["api-key"]);

    expect(registry.harnesses["claude-code"].structuredOutput).toBe("native-json-schema");
    expect(registry.harnesses.codex.structuredOutput).toBe("native-json-schema");
    expect(registry.harnesses.antigravity.structuredOutput).toBe("native-json-schema");
    expect(registry.harnesses.opencode.structuredOutput).toBe("tagged-json");

    expect(registry.models["claude-sonnet-5-6"]).toMatchObject({
      harness: "claude-code",
      modelId: "claude-sonnet-5-6",
      verified: true,
      allowedRoles: ["implement", "fix", "review"],
    });
    expect(registry.models["claude-opus-5-6"]).toMatchObject({
      harness: "claude-code",
      modelId: "claude-opus-5-6",
      verified: true,
      allowedRoles: ["implement", "fix", "review"],
    });
  });

  it("supports project-level model ID and brand-new preset overrides without code changes", () => {
    const base = getDefaultRegistry();
    const merged = applyRegistryOverrides(base, {
      models: {
        "claude-opus": {
          modelId: "claude-opus-5-6",
          verified: true,
        },
        "custom-openrouter-reviewer": {
          label: "Custom OpenRouter Reviewer",
          harness: "opencode",
          modelId: "openrouter/deepseek/deepseek-v4.2-reasoner",
          verified: true,
          allowedRoles: ["review"],
          defaultEffort: "high",
        },
      },
      defaultRolePresets: {
        review: "custom-openrouter-reviewer",
      },
    });

    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.registry.models["claude-opus"]?.modelId).toBe("claude-opus-5-6");
    expect(merged.registry.models["custom-openrouter-reviewer"]?.harness).toBe("opencode");
    expect(merged.registry.defaultRolePresets.review).toBe("custom-openrouter-reviewer");
  });

  it("rejects invalid overrides with structured reason codes", () => {
    const base = getDefaultRegistry();
    const merged = applyRegistryOverrides(base, {
      models: {
        "brand-new-without-harness": {
          modelId: "some-model",
        },
        "claude-opus": {
          modelId: "bad model id with spaces!",
        },
      },
    });

    expect(merged.ok).toBe(false);
    if (merged.ok) return;
    expect(merged.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["REGISTRY_INVALID_PRESET", "REGISTRY_INVALID_MODEL_ID"]),
    );
  });

  it("rejects malformed registry JSON versions or missing harnesses", () => {
    const invalid = parseRegistry({ registryVersion: 99, harnesses: {}, models: {} });
    expect(invalid.ok).toBe(false);
    if (invalid.ok) return;
    expect(invalid.issues.map((issue) => issue.code)).toContain("REGISTRY_UNSUPPORTED_VERSION");
  });
});

describe("underlying model identity normalization", () => {
  it("treats provider prefixes, context suffixes, snapshots, effort suffixes, and minor version separators as the same underlying model", () => {
    expect(sameUnderlyingModel("claude-opus-5-5", "openrouter/anthropic/claude-opus-5.5")).toBe(true);
    expect(sameUnderlyingModel("claude-opus-5-5", "claude-opus-5-5[1m]")).toBe(true);
    expect(sameUnderlyingModel("claude-opus-5-5", "claude-opus-5-5-20261101")).toBe(true);
    expect(sameUnderlyingModel("claude-opus-5-5", "claude-opus-5-5-2026-11-01")).toBe(true);
    expect(sameUnderlyingModel("gemini-4-neon", "gemini-4-neon-high")).toBe(true);
    expect(sameUnderlyingModel("gemini-4-neon", "google/gemini-4-neon:high")).toBe(true);
    expect(sameUnderlyingModel("gpt-6.2-sol", "openai/gpt-6-2-sol-xhigh")).toBe(true);
    expect(sameUnderlyingModel("deepseek/deepseek-v4.1-flash-1017", "openrouter/deepseek/deepseek-v4.1-flash-1017:free")).toBe(true);
  });

  it("distinguishes genuinely different models", () => {
    expect(sameUnderlyingModel("claude-opus-5-5", "claude-fable-5-2")).toBe(false);
    expect(sameUnderlyingModel("gpt-6.2-sol", "gpt-6.3-astra")).toBe(false);
    expect(sameUnderlyingModel("claude-opus-5-5", "gemini-4-neon")).toBe(false);
    expect(sameUnderlyingModel("deepseek/deepseek-v4.1-flash-1017", "deepseek/deepseek-v4.1-pro")).toBe(false);
  });

  it("respects explicit underlyingModel overrides for custom deployment aliases", () => {
    expect(canonicalUnderlyingModel("my-custom-deployment", "anthropic/claude-opus-5-5")).toBe("claude-opus-5-5");
  });

  it("verifies live reported answering models against requested models", () => {
    expect(matchesRequestedModel("claude-opus-5-5", "claude-opus-5-5-20261101")).toBe(true);
    expect(matchesRequestedModel("claude-opus-5-5", "claude-opus-5-5[1m]")).toBe(true);
    expect(matchesRequestedModel("gemini-4-neon", "gemini-4-neon-high")).toBe(true);
    expect(matchesRequestedModel("openrouter/anthropic/claude-fable-5.2", "anthropic/claude-fable-5-2")).toBe(true);
    expect(matchesRequestedModel("claude-opus-5-5", "claude-haiku-5-5")).toBe(false);
  });
});

describe("role assignment resolution and requireDistinctReviewer", () => {
  it("resolves default roles with a distinct reviewer model", () => {
    const registry = getDefaultRegistry();
    const resolved = resolveRoleAssignments(registry, {
      roles: {},
      requireDistinctReviewer: true,
      prCopyMode: "deterministic",
    });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.assignments.implement.harness).toBe("claude-code");
    expect(resolved.assignments.review.harness).toBe("claude-code");
    expect(
      sameUnderlyingModel(resolved.assignments.implement.underlyingModel, resolved.assignments.review.underlyingModel),
    ).toBe(false);
    expect(resolved.assignments["pr-writer"]).toBeUndefined();
  });

  it("blocks reviewer using the same underlying model as implementer even across different harnesses or suffixes", () => {
    const registry = getDefaultRegistry();
    const resolved = resolveRoleAssignments(registry, {
      roles: {
        implement: { harness: "claude-code", model: "claude-opus-5-5" },
        fix: { harness: "claude-code", model: "claude-opus-5-5" },
        review: { harness: "opencode", model: "openrouter/anthropic/claude-opus-5.5:high" },
      },
      requireDistinctReviewer: true,
      prCopyMode: "deterministic",
    });

    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.issues.map((issue) => issue.code)).toContain("CONFIG_REVIEWER_NOT_DISTINCT");
  });

  it("blocks reviewer matching fixer even when implementer differs", () => {
    const registry = getDefaultRegistry();
    const resolved = resolveRoleAssignments(registry, {
      roles: {
        implement: { harness: "claude-code", model: "claude-opus-5-5" },
        fix: { harness: "antigravity", model: "gemini-4-neon" },
        review: { harness: "antigravity", model: "gemini-4-neon-high" },
      },
      requireDistinctReviewer: true,
      prCopyMode: "deterministic",
    });

    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.issues.some((issue) => issue.code === "CONFIG_REVIEWER_NOT_DISTINCT" && issue.path === "roles.review")).toBe(true);
  });

  it("allows same reviewer model only when requireDistinctReviewer is explicitly false", () => {
    const registry = getDefaultRegistry();
    const resolved = resolveRoleAssignments(registry, {
      roles: {
        implement: { harness: "claude-code", model: "claude-opus-5-5" },
        fix: { harness: "claude-code", model: "claude-opus-5-5" },
        review: { harness: "claude-code", model: "claude-opus-5-5-20261101" },
      },
      requireDistinctReviewer: false,
      prCopyMode: "deterministic",
    });

    expect(resolved.ok).toBe(true);
  });

  it("rejects unsupported credentialMode for a harness (e.g. opencode subscription)", () => {
    const registry = getDefaultRegistry();
    const resolved = resolveRoleAssignments(registry, {
      roles: {
        implement: { harness: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash-1017", credentialMode: "subscription" },
      },
      requireDistinctReviewer: true,
      prCopyMode: "deterministic",
    });

    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.issues.map((issue) => issue.code)).toContain("CONFIG_CREDENTIAL_MODE_UNSUPPORTED");
  });

  it("uses a credential mode's own egress hosts unless the project sets a list, and rejects invalid ones", () => {
    const registry = getDefaultRegistry();
    const { antigravity, codex } = registry.harnesses;
    const subscriptionHosts = ["oauth2.googleapis.com", "www.googleapis.com", "daily-cloudcode-pa.googleapis.com"];
    expect(egressHostsFor(antigravity)).toEqual(["generativelanguage.googleapis.com"]);
    expect(egressHostsFor(antigravity, "subscription")).toEqual(subscriptionHosts);
    expect(egressHostsFor(codex, "subscription")).toEqual(["api.openai.com"]);

    const hostsAfter = (patch: HarnessOverride) => {
      const result = applyRegistryOverrides(registry, { harnesses: { antigravity: patch } });
      if (!result.ok) throw new Error("override was refused");
      return egressHostsFor(result.registry.harnesses.antigravity, "subscription");
    };
    expect(hostsAfter({ label: "agy" })).toEqual(subscriptionHosts);
    expect(hostsAfter({ defaultEgressHosts: ["proxy.example.com"] })).toEqual(["proxy.example.com"]);

    const subscription = { ...antigravity.credentials.subscription, egressHosts: ["not a host"] };
    const invalid = parseRegistry({
      ...registry,
      harnesses: { ...registry.harnesses, antigravity: { ...antigravity, credentials: { ...antigravity.credentials, subscription } } },
    });
    expect(invalid.ok ? [] : invalid.issues.map((issue) => issue.path)).toContain(
      "harnesses.antigravity.credentials.subscription.egressHosts",
    );
  });

  it("applies per-project verified-capability overrides to verify custom models and disable harnesses", () => {
    const registry = getDefaultRegistry();
    const verifiedResult = resolveRoleAssignments(registry, {
      roles: {
        implement: { harness: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash-1017" },
        fix: { harness: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash-1017" },
        review: { harness: "claude-code", model: "claude-fable-5-2" },
      },
      requireDistinctReviewer: true,
      prCopyMode: "deterministic",
      verifiedCapabilities: {
        requireVerifiedModels: true,
        models: {
          "opencode:openrouter/deepseek/deepseek-v4.1-flash-1017": { verified: true },
        },
      },
    });
    expect(verifiedResult.ok).toBe(true);
    if (verifiedResult.ok) {
      expect(verifiedResult.assignments.implement.verified).toBe(true);
    }

    const unverifiedResult = resolveRoleAssignments(registry, {
      roles: {
        implement: { harness: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash-1017" },
        fix: { harness: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash-1017" },
        review: { harness: "claude-code", model: "claude-fable-5-2" },
      },
      requireDistinctReviewer: true,
      prCopyMode: "deterministic",
      verifiedCapabilities: {
        requireVerifiedModels: true,
      },
    });
    expect(unverifiedResult.ok).toBe(false);
    if (!unverifiedResult.ok) {
      expect(unverifiedResult.issues.map((issue) => issue.code)).toContain("CONFIG_UNVERIFIED_MODEL");
    }
  });

  it("resolves default pr-writer to the small model for the implementing provider and inherits its credentialMode", () => {
    const registry = getDefaultRegistry();
    expect(registry.models["codex-luna"]).toMatchObject({
      harness: "codex",
      modelId: "gpt-6-luna",
      verified: false,
      allowedRoles: ["pr-writer"],
    });
    expect(registry.models["antigravity-hydrogen"]).toMatchObject({
      harness: "antigravity",
      modelId: "gemini-4-hydrogen",
      verified: false,
      allowedRoles: ["pr-writer"],
    });
    expect(registry.models["opencode-deepseek"]?.allowedRoles).toContain("pr-writer");

    const cases = [
      {
        implement: { preset: "claude-opus", credentialMode: "subscription" as const },
        review: { preset: "claude-fable", credentialMode: "subscription" as const },
        expectedHarness: "claude-code",
        expectedModelId: "claude-haiku-5-5",
        expectedCredentialMode: "subscription",
        expectedVerified: true,
      },
      {
        implement: { preset: "codex-sol", credentialMode: "subscription" as const },
        review: { preset: "codex-astra", credentialMode: "subscription" as const },
        expectedHarness: "codex",
        expectedModelId: "gpt-6-luna",
        expectedCredentialMode: "subscription",
        expectedVerified: false,
      },
      {
        implement: { preset: "antigravity-neon" },
        review: { preset: "claude-fable" },
        expectedHarness: "antigravity",
        expectedModelId: "gemini-4-hydrogen",
        expectedCredentialMode: "api-key",
        expectedVerified: false,
      },
      {
        implement: { preset: "opencode-deepseek" },
        review: { preset: "claude-fable" },
        expectedHarness: "opencode",
        expectedModelId: "openrouter/deepseek/deepseek-v4.1-flash-1017",
        expectedCredentialMode: "api-key",
        expectedVerified: false,
      },
    ];

    for (const c of cases) {
      const resolved = resolveRoleAssignments(registry, {
        roles: {
          implement: c.implement,
          fix: c.implement,
          review: c.review,
        },
        requireDistinctReviewer: true,
        prCopyMode: "llm",
        verifiedCapabilities: { requireVerifiedModels: false },
      });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) continue;
      expect(resolved.assignments["pr-writer"]).toMatchObject({
        role: "pr-writer",
        harness: c.expectedHarness,
        modelId: c.expectedModelId,
        credentialMode: c.expectedCredentialMode,
        verified: c.expectedVerified,
      });
    }

    // Explicit pr-writer override on another harness uses its own default credentialMode, not implement's subscription.
    const crossHarnessOverride = resolveRoleAssignments(registry, {
      roles: {
        implement: { preset: "claude-opus", credentialMode: "subscription" },
        fix: { preset: "claude-opus", credentialMode: "subscription" },
        review: { preset: "claude-fable", credentialMode: "subscription" },
        "pr-writer": { preset: "opencode-deepseek" },
      },
      requireDistinctReviewer: true,
      prCopyMode: "llm",
      verifiedCapabilities: { requireVerifiedModels: false },
    });
    expect(crossHarnessOverride.ok).toBe(true);
    if (crossHarnessOverride.ok) {
      expect(crossHarnessOverride.assignments["pr-writer"]?.harness).toBe("opencode");
      expect(crossHarnessOverride.assignments["pr-writer"]?.credentialMode).toBe("api-key");
    }
  });
});
