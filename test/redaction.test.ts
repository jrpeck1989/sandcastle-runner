import { describe, expect, it } from "vitest";
import { GIT_HOST_VARIABLES, gitEnvironment } from "../src/core/git-env.ts";
import { DEFAULT_MAX_CHARS, fenceSafe, sanitise, secretValuesFrom } from "../src/core/redaction.ts";
import { SECRET_NAME, SECRET_NAME_ERE } from "../src/core/secret-names.ts";

const join = (...parts: string[]): string => parts.join("");

describe("git environment allow-list", () => {
  it("drops irrelevant Windows OS variables and forwards only POSIX host variables plus GIT_TERMINAL_PROMPT=0", () => {
    for (const windowsVar of ["SystemRoot", "USERPROFILE", "APPDATA", "PATHEXT"]) {
      expect(GIT_HOST_VARIABLES).not.toContain(windowsVar);
    }

    const env = gitEnvironment(
      {
        PATH: "/usr/bin:/bin",
        HOME: "/tmp/home",
        SystemRoot: "C:\\Windows",
        USERPROFILE: "C:\\Users\\dev",
        APPDATA: "C:\\Users\\dev\\AppData",
        PATHEXT: ".COM;.EXE",
        GITHUB_TOKEN: "should-not-pass",
        ANTHROPIC_API_KEY: "should-not-pass",
      },
      { GIT_NO_LAZY_FETCH: "1" },
    );

    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/home",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
    });
  });
});

describe("secret names and redaction", () => {
  it("matches secret-looking variable names consistently between JS RegExp and POSIX ERE", () => {
    for (const name of ["API_KEY", "GH_TOKEN", "APP_SECRET", "DB_PASSWORD", "USER_PASSWD", "AUTH_HEADER", "CREDENTIAL_JSON", "MY_PAT", "PAT_VALUE", "SSH_PRIVATE"]) {
      expect(SECRET_NAME.test(name), `${name} should match SECRET_NAME`).toBe(true);
    }
    for (const safe of ["PATH", "HOME", "NODE_ENV", "OPENCODE_CONFIG_CONTENT", "PATTERN_MATCH"]) {
      expect(SECRET_NAME.test(safe), `${safe} should not match SECRET_NAME`).toBe(false);
    }
    expect(SECRET_NAME_ERE).toContain("KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PAT$|PAT_|PRIVATE");
  });

  it("extracts only secret-named environment values of at least 6 characters", () => {
    const values = secretValuesFrom({
      NODE_ENV: "production",
      SHORT_KEY: "12345",
      LONG_TOKEN: "secret-token-value",
      EMPTY_SECRET: "",
      UNDEFINED_AUTH: undefined,
    });
    expect(values).toEqual(["secret-token-value"]);
  });

  it("strips ANSI codes, redacts longest-first and fallback token shapes before truncating", () => {
    const shortSecret = "secret123";
    const longSecret = "secret123-extended-value";
    const ghToken = join("gh", "p_", "A".repeat(24));
    const antToken = join("sk-", "ant-api03-", "b".repeat(16));
    const orToken = join("sk-", "or-v1-", "c".repeat(20));
    const openaiToken = join("sk-", "proj-", "d".repeat(20));
    const linearToken = join("lin_", "api_", "e".repeat(20));
    const geminiToken = join("AI", "za", "f".repeat(35));

    const input = [
      "\u001b[31mError:\u001b[0m",
      `long=${longSecret}`,
      `short=${shortSecret}`,
      `gh=${ghToken}`,
      `ant=${antToken}`,
      `or=${orToken}`,
      `openai=${openaiToken}`,
      `linear=${linearToken}`,
      `gemini=${geminiToken}`,
    ].join(" ");

    const out = sanitise(input, [shortSecret, longSecret], DEFAULT_MAX_CHARS);
    expect(out).not.toContain("\u001b[");
    expect(out).not.toContain(shortSecret);
    expect(out).not.toContain(longSecret);
    expect(out).not.toContain(ghToken);
    expect(out).not.toContain(antToken);
    expect(out).not.toContain(orToken);
    expect(out).not.toContain(openaiToken);
    expect(out).not.toContain(linearToken);
    expect(out).not.toContain(geminiToken);
    expect(out).toBe("Error: long=[redacted] short=[redacted] gh=[redacted] ant=[redacted] or=[redacted] openai=[redacted] linear=[redacted] gemini=[redacted]");
  });

  it("redacts a secret straddling the truncation boundary before cutting", () => {
    const secret = "super-sensitive-value-999";
    const text = `${"a".repeat(20)}${secret}${"b".repeat(20)}`;
    const out = sanitise(text, [secret], 35);
    expect(out).not.toContain("super");
    expect(out).toContain("[redacted]");
    expect(out).toContain("[truncated");
  });

  it("neutralises fenced code block delimiters in fenceSafe", () => {
    const out = fenceSafe("hello\n```sh\nrm -rf /\n```\n", []);
    expect(out).toBe("hello\n'''sh\nrm -rf /\n'''");
  });
});
