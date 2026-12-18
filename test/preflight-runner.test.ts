import { describe, expect, it } from "vitest";
import { scopeConfigToProvider } from "../src/adapters/preflight-runner.ts";
import { parseRunnerConfig } from "../src/core/config-schema.ts";

describe("scopeConfigToProvider (SPEC-8)", () => {
  it("preserves user-configured role models for the matching provider and honors verifiedCapabilities.models", () => {
    const parsed = parseRunnerConfig({
      schemaVersion: 1,
      roles: {
        implement: { harness: "opencode", model: "openrouter/anthropic/custom-dev-model", effort: "high" },
        fix: { harness: "opencode", model: "openrouter/anthropic/custom-dev-model", effort: "high" },
        review: { harness: "claude-code", model: "claude-fable-5-2" },
        "pr-writer": { harness: "opencode", model: "openrouter/openai/custom-pr-writer" },
      },
      verifiedCapabilities: {
        requireVerifiedModels: true,
        models: {
          "opencode:openrouter/anthropic/custom-dev-model": { verified: true },
          "opencode:openrouter/openai/custom-pr-writer": { verified: true },
          "opencode:openrouter/deepseek/deepseek-v4.1-flash-1017": { verified: true },
        },
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const scoped = scopeConfigToProvider(parsed.config, "opencode");
    expect(scoped.roles.implement.modelId).toBe("openrouter/anthropic/custom-dev-model");
    expect(scoped.roles.implement.verified).toBe(true);
    expect(scoped.roles.fix.modelId).toBe("openrouter/anthropic/custom-dev-model");
    expect(scoped.roles.fix.verified).toBe(true);
    expect(scoped.roles["pr-writer"]?.modelId).toBe("openrouter/openai/custom-pr-writer");
    expect(scoped.roles["pr-writer"]?.verified).toBe(true);
    // Review was on claude-code, so it falls back to an opencode preset distinct from implement, honoring verifiedCapabilities.models
    expect(scoped.roles.review.harness).toBe("opencode");
    expect(scoped.roles.review.underlyingModel).not.toBe(scoped.roles.implement.underlyingModel);
    expect(scoped.roles.review.verified).toBe(true);
  });
});
