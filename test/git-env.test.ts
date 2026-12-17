import { describe, expect, it } from "vitest";
import { GIT_HOST_VARIABLES, gitEnvironment } from "../src/core/git-env.ts";
import { isSecretEnvKey, SECRET_NAME } from "../src/core/secret-names.ts";

describe("gitEnvironment", () => {
  it("forwards only allow-listed POSIX host variables and disables terminal prompts", () => {
    const env = gitEnvironment(
      {
        PATH: "/usr/bin:/bin",
        HOME: "/home/runner",
        LANG: "C.UTF-8",
        GITHUB_TOKEN: "should-not-leak",
        ANTHROPIC_API_KEY: "should-not-leak",
        SystemRoot: "C:\\Windows",
        USERPROFILE: "C:\\Users\\runner",
        APPDATA: "C:\\Users\\runner\\AppData",
        PATHEXT: ".EXE",
      },
      { GIT_NO_LAZY_FETCH: "1" },
    );

    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/runner",
      LANG: "C.UTF-8",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
    });
  });

  it("does not include Windows-only environment variables in the allow-list", () => {
    const vars: readonly string[] = GIT_HOST_VARIABLES;
    expect(vars).not.toContain("SystemRoot");
    expect(vars).not.toContain("USERPROFILE");
    expect(vars).not.toContain("APPDATA");
    expect(vars).not.toContain("PATHEXT");
  });

  it("lets extra variables override defaults when explicitly passed", () => {
    const env = gitEnvironment({ HOME: "/home/a" }, { HOME: "/tmp/clean", GIT_INDEX_FILE: "/tmp/idx" });
    expect(env.HOME).toBe("/tmp/clean");
    expect(env.GIT_INDEX_FILE).toBe("/tmp/idx");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });
});

describe("secret env key detection", () => {
  it.each([
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "ACTIONS_RUNTIME_TOKEN",
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CODEX_ACCESS_TOKEN",
    "GEMINI_API_KEY",
    "OPENROUTER_API_KEY",
    "LINEAR_API_KEY",
    "MY_CUSTOM_SECRET",
    "DB_PASSWORD",
    "PRIVATE_CERT",
    "MY_PAT",
    "PAT_VALUE",
    "AUTH_HEADER",
    "AWS_CREDENTIAL_FILE",
  ])("identifies %s as a secret-like environment key", (key) => {
    expect(isSecretEnvKey(key)).toBe(true);
  });

  it.each(["PATH", "HOME", "NODE_ENV", "CI", "TZ", "LANG", "PATTERN_NAME", "DISPATCH_MODE"])(
    "allows non-secret variable %s",
    (key) => {
      expect(SECRET_NAME.test(key)).toBe(false);
      expect(isSecretEnvKey(key)).toBe(false);
    },
  );
});
