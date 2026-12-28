import { describe, expect, it } from "vitest";
import {
  allProviderCredentialNames,
  checkContainerEnv,
  checkSecretFreeEnv,
  containerVarsFor,
  credentialPlan,
  validateProviderCredentialValue,
} from "../src/core/credential-guard.ts";
import { getDefaultRegistry } from "../src/core/harness-registry.ts";
import { antigravitySignIn, base64, FAKE_REFRESH_TOKEN } from "./helpers/antigravity-sign-in.ts";

const join = (...parts: string[]): string => parts.join("");

describe("credential guard", () => {
  const registry = getDefaultRegistry();

  it("resolves the exact single container credential for each harness", () => {
    expect(
      credentialPlan("claude-code", { SANDCASTLE_CLAUDE_API_KEY: "test-claude-key" }, { registry, credentialMode: "api-key" }),
    ).toEqual({
      ok: true,
      mode: "api-key",
      containerVar: "ANTHROPIC_API_KEY",
      hostVar: "SANDCASTLE_CLAUDE_API_KEY",
      env: { ANTHROPIC_API_KEY: "test-claude-key" },
    });

    expect(
      credentialPlan(
        "claude-code",
        { SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: "test-claude-sub" },
        { registry, credentialMode: "subscription" },
      ),
    ).toEqual({
      ok: true,
      mode: "subscription",
      containerVar: "CLAUDE_CODE_OAUTH_TOKEN",
      hostVar: "SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN",
      env: { CLAUDE_CODE_OAUTH_TOKEN: "test-claude-sub" },
    });

    expect(
      credentialPlan("codex", { SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN: "test-codex-sub" }, { registry, credentialMode: "subscription" }),
    ).toEqual({
      ok: true,
      mode: "subscription",
      containerVar: "CODEX_ACCESS_TOKEN",
      hostVar: "SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN",
      env: { CODEX_ACCESS_TOKEN: "test-codex-sub" },
    });

    expect(
      credentialPlan("antigravity", { SANDCASTLE_ANTIGRAVITY_API_KEY: "test-gemini-key" }, { registry }),
    ).toEqual({
      ok: true,
      mode: "api-key",
      containerVar: "GEMINI_API_KEY",
      hostVar: "SANDCASTLE_ANTIGRAVITY_API_KEY",
      env: { GEMINI_API_KEY: "test-gemini-key" },
    });

    for (const value of [antigravitySignIn(), base64(antigravitySignIn())]) {
      expect(
        credentialPlan("antigravity", { SANDCASTLE_ANTIGRAVITY_SUBSCRIPTION_TOKEN: value }, { registry, credentialMode: "subscription" }),
      ).toEqual({
        ok: true,
        mode: "subscription",
        containerVar: "ANTIGRAVITY_OAUTH_TOKEN",
        hostVar: "SANDCASTLE_ANTIGRAVITY_SUBSCRIPTION_TOKEN",
        env: { ANTIGRAVITY_OAUTH_TOKEN: value },
      });
    }

    expect(
      credentialPlan("opencode", { SANDCASTLE_OPENROUTER_API_KEY: "test-openrouter-key" }, { registry }),
    ).toEqual({
      ok: true,
      mode: "api-key",
      containerVar: "OPENROUTER_API_KEY",
      hostVar: "SANDCASTLE_OPENROUTER_API_KEY",
      env: { OPENROUTER_API_KEY: "test-openrouter-key" },
    });
  });

  it("refuses ambiguous access when both API key and subscription token are set", () => {
    const result = credentialPlan(
      "claude-code",
      {
        SANDCASTLE_CLAUDE_API_KEY: "key-a",
        SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: "token-b",
      },
      { registry },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("ambiguous-access");
      expect(result.reason).toContain("both set");
    }
  });

  it("never silently falls back to a different billing mode when credentialMode is explicitly requested", () => {
    const apiRequestedButSubSet = credentialPlan(
      "claude-code",
      { SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: "sub-only" },
      { registry, credentialMode: "api-key" },
    );
    expect(apiRequestedButSubSet.ok).toBe(false);
    if (!apiRequestedButSubSet.ok) {
      expect(apiRequestedButSubSet.code).toBe("billing-mode-mismatch");
      expect(apiRequestedButSubSet.reason).toContain("no silent billing fallback");
    }

    const subRequestedButApiSet = credentialPlan(
      "codex",
      { SANDCASTLE_CODEX_API_KEY: "api-only" },
      { registry, credentialMode: "subscription" },
    );
    expect(subRequestedButApiSet.ok).toBe(false);
    if (!subRequestedButApiSet.ok) {
      expect(subRequestedButApiSet.code).toBe("billing-mode-mismatch");
    }
  });

  it("refuses unsupported credential modes and swapped Claude credential prefixes", () => {
    const unsupported = credentialPlan(
      "opencode",
      { SANDCASTLE_OPENROUTER_API_KEY: "openrouter-key" },
      { registry, credentialMode: "subscription" },
    );
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) expect(unsupported.code).toBe("unsupported-credential-mode");

    const swappedApiInSub = credentialPlan(
      "claude-code",
      { SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: join("sk-", "ant-api-wrongslot") },
      { registry, credentialMode: "subscription" },
    );
    expect(swappedApiInSub.ok).toBe(false);
    if (!swappedApiInSub.ok) expect(swappedApiInSub.code).toBe("swapped-credential");

    const swappedSubInApi = validateProviderCredentialValue("claude-code", "api-key", join("sk-", "ant-oat-wrongslot"));
    expect(swappedSubInApi).toContain("subscription token");
  });

  it("keeps the two Antigravity billing modes apart", () => {
    const API_SLOT = "SANDCASTLE_ANTIGRAVITY_API_KEY";
    const SUB_SLOT = "SANDCASTLE_ANTIGRAVITY_SUBSCRIPTION_TOKEN";
    const signIn = antigravitySignIn();
    const codeFor = (env: Record<string, string>, credentialMode?: "api-key" | "subscription") => {
      const plan = credentialPlan("antigravity", env, { registry, ...(credentialMode === undefined ? {} : { credentialMode }) });
      if (plan.ok) return "ok";
      expect(plan.reason).not.toContain(FAKE_REFRESH_TOKEN);
      return plan.code;
    };
    expect(codeFor({ [API_SLOT]: "gemini-key", [SUB_SLOT]: signIn })).toBe("ambiguous-access");
    expect(codeFor({ [API_SLOT]: "gemini-key", [SUB_SLOT]: signIn }, "subscription")).toBe("ambiguous-access");
    expect(codeFor({ [API_SLOT]: "gemini-key" }, "subscription")).toBe("billing-mode-mismatch");
    expect(codeFor({ [SUB_SLOT]: signIn }, "api-key")).toBe("billing-mode-mismatch");
    expect(codeFor({ [SUB_SLOT]: join("AI", "za", "x".repeat(35)) })).toBe("swapped-credential");
    expect(codeFor({ [SUB_SLOT]: FAKE_REFRESH_TOKEN })).toBe("swapped-credential");
    for (const value of [signIn, base64(signIn)]) expect(codeFor({ [API_SLOT]: value })).toBe("swapped-credential");
    expect(checkContainerEnv("antigravity", { GEMINI_API_KEY: "a", ANTIGRAVITY_OAUTH_TOKEN: signIn }, { registry })).toHaveLength(1);
    expect(checkContainerEnv("codex", { CODEX_API_KEY: "a", ANTIGRAVITY_OAUTH_TOKEN: "" }, { registry })).toHaveLength(1);
  });

  it("rejects forbidden, empty-string, foreign, secret-like, missing, or dual credentials in container env", () => {
    expect(checkContainerEnv("claude-code", { ANTHROPIC_API_KEY: "valid" }, { registry, credentialMode: "api-key" })).toEqual([]);
    expect(
      checkContainerEnv(
        "opencode",
        { OPENROUTER_API_KEY: "valid", OPENCODE_CONFIG_CONTENT: '{"permission":{"*":"allow"}}' },
        { registry, credentialMode: "api-key" },
      ),
    ).toEqual([]);

    // Empty-string forbidden vars MUST still fail (Sandcastle resolveEnv fills blanks from host).
    const leaks = checkContainerEnv(
      "claude-code",
      {
        ANTHROPIC_API_KEY: "valid",
        GH_TOKEN: "",
        GITHUB_APP_PRIVATE_KEY: "",
        LINEAR_API_KEY: "",
        OPENAI_API_KEY: "",
        CUSTOM_WEBHOOK_SECRET: "",
      },
      { registry },
    );
    expect(leaks).toHaveLength(5);

    // Blank active credential must also fail.
    const blankActive = checkContainerEnv("claude-code", { ANTHROPIC_API_KEY: "   " }, { registry });
    expect(blankActive.some((p) => p.includes("blank"))).toBe(true);

    // Dual active credentials must fail.
    const dual = checkContainerEnv(
      "claude-code",
      { ANTHROPIC_API_KEY: "a", CLAUDE_CODE_OAUTH_TOKEN: "b" },
      { registry },
    );
    expect(dual.some((p) => p.includes("both set"))).toBe(true);

    // Wrong container var for explicit credentialMode must fail.
    const wrongMode = checkContainerEnv(
      "claude-code",
      { CLAUDE_CODE_OAUTH_TOKEN: "b" },
      { registry, credentialMode: "api-key" },
    );
    expect(wrongMode.some((p) => p.includes("ANTHROPIC_API_KEY"))).toBe(true);
  });

  it("rejects every secret-like or credential key in secret-free verification container environments", () => {
    expect(checkSecretFreeEnv({ NODE_ENV: "test", CI: "true", TZ: "UTC" })).toEqual([]);
    const problems = checkSecretFreeEnv({
      NODE_ENV: "test",
      GH_TOKEN: "",
      ANTHROPIC_API_KEY: "",
      OPENROUTER_API_KEY: "abc",
      MY_AUTH_VALUE: "",
    });
    expect(problems).toHaveLength(4);
  });

  it("enumerates container vars and all provider credential names from the registry", () => {
    expect(new Set(containerVarsFor("claude-code", registry))).toEqual(
      new Set(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]),
    );
    expect(allProviderCredentialNames(registry)).toEqual(
      expect.arrayContaining([
        "ANTHROPIC_API_KEY",
        "SANDCASTLE_CLAUDE_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN",
        "CODEX_API_KEY",
        "CODEX_ACCESS_TOKEN",
        "GEMINI_API_KEY",
        "ANTIGRAVITY_OAUTH_TOKEN",
        "SANDCASTLE_ANTIGRAVITY_SUBSCRIPTION_TOKEN",
        "OPENROUTER_API_KEY",
      ]),
    );
  });
});
