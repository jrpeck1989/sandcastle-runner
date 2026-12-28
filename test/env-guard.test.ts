import { describe, expect, it } from "vitest";
import {
  checkSandboxEnvFile,
  extractEnvKeys,
  extractEnvValues,
  GITHUB_APP_KEYS,
  HOST_ONLY_KEYS,
  isGitHubCredentialName,
  PROVIDER_KEYS,
} from "../src/core/env-guard.ts";

describe("sandbox .env file guard", () => {
  it("accepts undefined content or files containing only non-secret configuration variables", () => {
    expect(checkSandboxEnvFile(undefined)).toEqual([]);
    expect(checkSandboxEnvFile("# comment\n\nNODE_ENV=test\nTZ=UTC\n")).toEqual([]);
  });

  it("extracts keys and quoted/escaped values matching Sandcastle parseEnvFile semantics", () => {
    const content = [
      "# ignore me",
      'FOO="hello\\nworld"',
      "BAR='single'",
      "BLANK=",
      "export EXPORTED=yes",
      "DUP=first",
      "DUP=second",
    ].join("\n");

    expect(extractEnvKeys(content)).toEqual(["FOO", "BAR", "BLANK", "EXPORTED", "DUP", "DUP"]);
    expect(extractEnvValues(content)).toEqual({
      FOO: "hello\nworld",
      BAR: "single",
      BLANK: "",
      EXPORTED: "yes",
      DUP: "second",
    });
  });

  it("rejects blank-valued host-only, GitHub App, provider, and secret-like keys even with export prefix", () => {
    const content = [
      "GH_TOKEN=",
      "export GITHUB_TOKEN=",
      "LINEAR_API_KEY=",
      "SANDCASTLE_APP_PRIVATE_KEY=",
      "ANTHROPIC_API_KEY=",
      "OPENROUTER_API_KEY=",
      "MY_CUSTOM_SECRET=",
    ].join("\n");

    const problems = checkSandboxEnvFile(content);
    expect(problems).toHaveLength(7);
    expect(problems.some((p) => p.includes("GH_TOKEN"))).toBe(true);
    expect(problems.some((p) => p.includes("GITHUB_TOKEN"))).toBe(true);
    expect(problems.some((p) => p.includes("LINEAR_API_KEY"))).toBe(true);
    expect(problems.some((p) => p.includes("SANDCASTLE_APP_PRIVATE_KEY"))).toBe(true);
    expect(problems.some((p) => p.includes("ANTHROPIC_API_KEY"))).toBe(true);
    expect(problems.some((p) => p.includes("OPENROUTER_API_KEY"))).toBe(true);
    expect(problems.some((p) => p.includes("MY_CUSTOM_SECRET"))).toBe(true);
  });

  it("classifies GitHub tokens and App keys as GitHub credential names", () => {
    for (const key of [...HOST_ONLY_KEYS.filter((k) => k.includes("GH") || k.includes("GITHUB")), ...GITHUB_APP_KEYS, "GH_CUSTOM", "GITHUB_PAT"]) {
      expect(isGitHubCredentialName(key), `${key} should be classified as GitHub credential`).toBe(true);
    }
    expect(PROVIDER_KEYS).toEqual(
      expect.arrayContaining(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "GEMINI_API_KEY", "ANTIGRAVITY_OAUTH_TOKEN", "OPENROUTER_API_KEY"]),
    );
  });
});
