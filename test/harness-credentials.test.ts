import { describe, expect, it } from "vitest";
import { getDefaultRegistry } from "../src/core/harness-registry.ts";
import {
  checkSandboxEnvFile,
  isGitHubCredentialName,
  resolveHostCredentials,
  validateContainerEnv,
} from "../src/core/harness-credentials.ts";
import { antigravitySignIn } from "./helpers/antigravity-sign-in.ts";

const registry = getDefaultRegistry();
const DUMMY = "dummy-credential-for-tests";

describe("resolveHostCredentials", () => {
  it("resolves exactly the active credential mode for claude-code and codex", () => {
    expect(
      resolveHostCredentials("claude-code", { SANDCASTLE_CLAUDE_API_KEY: DUMMY }, "api-key", registry),
    ).toEqual({
      ok: true,
      credentialMode: "api-key",
      env: { ANTHROPIC_API_KEY: DUMMY },
    });

    expect(
      resolveHostCredentials("claude-code", { SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: DUMMY }, "subscription", registry),
    ).toEqual({
      ok: true,
      credentialMode: "subscription",
      env: { CLAUDE_CODE_OAUTH_TOKEN: DUMMY },
    });

    expect(
      resolveHostCredentials("codex", { SANDCASTLE_CODEX_API_KEY: DUMMY }, "api-key", registry),
    ).toEqual({
      ok: true,
      credentialMode: "api-key",
      env: { CODEX_API_KEY: DUMMY },
    });

    expect(
      resolveHostCredentials("codex", { SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN: DUMMY }, "subscription", registry),
    ).toEqual({
      ok: true,
      credentialMode: "subscription",
      env: { CODEX_ACCESS_TOKEN: DUMMY },
    });

    expect(
      resolveHostCredentials("antigravity", { SANDCASTLE_ANTIGRAVITY_API_KEY: DUMMY }, "api-key", registry),
    ).toEqual({
      ok: true,
      credentialMode: "api-key",
      env: { GEMINI_API_KEY: DUMMY },
    });

    expect(
      resolveHostCredentials("antigravity", { SANDCASTLE_ANTIGRAVITY_SUBSCRIPTION_TOKEN: antigravitySignIn() }, "subscription", registry),
    ).toEqual({
      ok: true,
      credentialMode: "subscription",
      env: { ANTIGRAVITY_OAUTH_TOKEN: antigravitySignIn() },
    });
  });

  it("refuses ambiguous dual-credential host setups and never silently picks one", () => {
    const claudeDual = resolveHostCredentials(
      "claude-code",
      {
        SANDCASTLE_CLAUDE_API_KEY: `${DUMMY}-api`,
        SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: `${DUMMY}-sub`,
      },
      "api-key",
      registry,
    );
    expect(claudeDual.ok).toBe(false);
    if (!claudeDual.ok) {
      expect(claudeDual.reason).toContain("ambiguous");
      expect(claudeDual.reason).toContain("SANDCASTLE_CLAUDE_API_KEY");
      expect(claudeDual.reason).toContain("SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN");
    }

    const codexDual = resolveHostCredentials(
      "codex",
      {
        SANDCASTLE_CODEX_API_KEY: `${DUMMY}-api`,
        SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN: `${DUMMY}-sub`,
      },
      "subscription",
      registry,
    );
    expect(codexDual.ok).toBe(false);
    if (!codexDual.ok) {
      expect(codexDual.reason).toContain("ambiguous");
    }
  });

  it("never silently falls back between subscription and api-key when a specific mode is requested", () => {
    const wantSubHaveKey = resolveHostCredentials(
      "claude-code",
      { SANDCASTLE_CLAUDE_API_KEY: DUMMY },
      "subscription",
      registry,
    );
    expect(wantSubHaveKey.ok).toBe(false);
    if (!wantSubHaveKey.ok) {
      expect(wantSubHaveKey.reason).toContain("subscription");
      expect(wantSubHaveKey.reason).toContain("SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN");
    }

    const wantKeyHaveSub = resolveHostCredentials(
      "codex",
      { SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN: DUMMY },
      "api-key",
      registry,
    );
    expect(wantKeyHaveSub.ok).toBe(false);
    if (!wantKeyHaveSub.ok) {
      expect(wantKeyHaveSub.reason).toContain("api-key");
      expect(wantKeyHaveSub.reason).toContain("SANDCASTLE_CODEX_API_KEY");
    }
  });

  it("explicitly refuses subscription mode for OpenCode", () => {
    const result = resolveHostCredentials("opencode", { SANDCASTLE_OPENROUTER_API_KEY: DUMMY }, "subscription", registry);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("opencode");
      expect(result.reason).toContain("subscription");
    }
  });

  it("refuses both Antigravity credentials at once, a fallback between them, and either one in the other's slot", () => {
    const API_SLOT = "SANDCASTLE_ANTIGRAVITY_API_KEY";
    const SUB_SLOT = "SANDCASTLE_ANTIGRAVITY_SUBSCRIPTION_TOKEN";
    const reasonFor = (env: Record<string, string>, mode?: "api-key" | "subscription"): string => {
      const result = resolveHostCredentials("antigravity", env, mode, registry);
      return result.ok ? "accepted" : result.reason;
    };
    expect(reasonFor({ [API_SLOT]: DUMMY, [SUB_SLOT]: antigravitySignIn() })).toContain("ambiguous access");
    expect(reasonFor({ [API_SLOT]: DUMMY }, "subscription")).toContain("refusing to silently fall back");
    expect(reasonFor({ [SUB_SLOT]: antigravitySignIn() }, "api-key")).toContain("refusing to silently fall back");
    expect(reasonFor({ [SUB_SLOT]: `${["AI", "za"].join("")}${"x".repeat(35)}` })).toContain("an API key is stored in the subscription");
    expect(reasonFor({ [API_SLOT]: antigravitySignIn() })).toContain("a subscription token is stored in the API key slot");
  });

  it("refuses missing or whitespace-only credentials and never falls back to container or foreign env vars", () => {
    expect(resolveHostCredentials("claude-code", { SANDCASTLE_CLAUDE_API_KEY: "   " }, "api-key", registry).ok).toBe(false);
    expect(resolveHostCredentials("codex", { CODEX_API_KEY: DUMMY, OPENAI_API_KEY: DUMMY }, "api-key", registry).ok).toBe(false);
    expect(resolveHostCredentials("antigravity", { GEMINI_API_KEY: DUMMY }, "api-key", registry).ok).toBe(false);
  });

  it("catches swapped Claude API key and OAuth subscription token prefixes", () => {
    const apiPrefix = ["sk", "ant", "api03"].join("-");
    const oatPrefix = ["sk", "ant", "oat01"].join("-");

    const keyInSubSlot = resolveHostCredentials(
      "claude-code",
      { SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: `${apiPrefix}-val` },
      "subscription",
      registry,
    );
    expect(keyInSubSlot.ok).toBe(false);
    if (!keyInSubSlot.ok) {
      expect(keyInSubSlot.reason).toContain("API key");
    }

    const subInKeySlot = resolveHostCredentials(
      "claude-code",
      { SANDCASTLE_CLAUDE_API_KEY: `${oatPrefix}-val` },
      "api-key",
      registry,
    );
    expect(subInKeySlot.ok).toBe(false);
    if (!subInKeySlot.ok) {
      expect(subInKeySlot.reason).toContain("subscription token");
    }
  });
});

describe("validateContainerEnv", () => {
  it("accepts exclusively the harness's credential for the requested mode", () => {
    expect(validateContainerEnv("claude-code", { ANTHROPIC_API_KEY: DUMMY }, "api-key", registry)).toEqual([]);
    expect(validateContainerEnv("claude-code", { CLAUDE_CODE_OAUTH_TOKEN: DUMMY }, "subscription", registry)).toEqual([]);
    expect(validateContainerEnv("codex", { CODEX_API_KEY: DUMMY }, "api-key", registry)).toEqual([]);
    expect(validateContainerEnv("codex", { CODEX_ACCESS_TOKEN: DUMMY }, "subscription", registry)).toEqual([]);
    expect(validateContainerEnv("antigravity", { GEMINI_API_KEY: DUMMY }, "api-key", registry)).toEqual([]);
    expect(
      validateContainerEnv("antigravity", { ANTIGRAVITY_OAUTH_TOKEN: antigravitySignIn() }, "subscription", registry),
    ).toEqual([]);
    expect(validateContainerEnv("opencode", { OPENROUTER_API_KEY: DUMMY }, "api-key", registry)).toEqual([]);
  });

  it("rejects dual credentials in the container env even when one is blank", () => {
    const problems = validateContainerEnv(
      "claude-code",
      { ANTHROPIC_API_KEY: DUMMY, CLAUDE_CODE_OAUTH_TOKEN: "" },
      "api-key",
      registry,
    );
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join(" ")).toContain("ANTHROPIC_API_KEY");
    expect(problems.join(" ")).toContain("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("rejects mode mismatch between requested credentialMode and provided container variable", () => {
    const problems = validateContainerEnv(
      "codex",
      { CODEX_API_KEY: DUMMY },
      "subscription",
      registry,
    );
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join(" ")).toContain("CODEX_ACCESS_TOKEN");
  });

  it("explicitly rejects subscription mode for OpenCode, and an unusable Antigravity sign-in without quoting it", () => {
    const problems = validateContainerEnv("opencode", { OPENROUTER_API_KEY: DUMMY }, "subscription", registry);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join(" ")).toContain("subscription");

    for (const mode of ["subscription", undefined] as const) {
      const malformed = validateContainerEnv("antigravity", { ANTIGRAVITY_OAUTH_TOKEN: "just-a-token" }, mode, registry);
      expect(malformed).toHaveLength(1);
      expect(malformed[0]).toContain("token.refresh_token");
      expect(malformed[0]).not.toContain("just-a-token");
    }
  });

  it("rejects GitHub credentials, foreign provider keys, and other secret-like names even when empty", () => {
    expect(isGitHubCredentialName("GH_TOKEN")).toBe(true);
    expect(isGitHubCredentialName("GITHUB_TOKEN")).toBe(true);
    expect(isGitHubCredentialName("ACTIONS_RUNTIME_TOKEN")).toBe(true);
    expect(isGitHubCredentialName("SANDCASTLE_APP_PRIVATE_KEY")).toBe(true);

    const problems = validateContainerEnv(
      "antigravity",
      {
        GEMINI_API_KEY: DUMMY,
        GH_TOKEN: "",
        ANTHROPIC_API_KEY: "",
        DB_PASSWORD: DUMMY,
      },
      "api-key",
      registry,
    );
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("GH_TOKEN");
    expect(problems[1]).toContain("ANTHROPIC_API_KEY");
    expect(problems[2]).toContain("DB_PASSWORD");
  });

  it("rejects empty or whitespace-only active credential value", () => {
    const problems = validateContainerEnv("antigravity", { GEMINI_API_KEY: "  " }, "api-key", registry);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join(" ")).toContain("GEMINI_API_KEY");
  });
});

describe("checkSandboxEnvFile", () => {
  it("flags host-only, provider, and secret-like keys even when blank or exported", () => {
    const content = [
      "# comment",
      "GH_TOKEN=",
      "export ANTHROPIC_API_KEY=",
      "OPENROUTER_API_KEY=",
      "CUSTOM_SECRET=value",
      "NODE_ENV=test",
    ].join("\n");
    const problems = checkSandboxEnvFile(content);
    expect(problems).toHaveLength(4);
    expect(problems[0]).toContain("GH_TOKEN");
    expect(problems[1]).toContain("ANTHROPIC_API_KEY");
    expect(problems[2]).toContain("OPENROUTER_API_KEY");
    expect(problems[3]).toContain("CUSTOM_SECRET");
  });
});
