/**
 * Environment variable names that look like secrets or carry host/provider credentials.
 * Shared across container guards, env guard, git isolation, and redaction.
 */

/** Regex matching environment variable names that look like credentials or secrets. */
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PAT\b|PAT_|PRIVATE/i;

/** Equivalent POSIX extended regular expression for `grep -E -i` checks inside containers. */
export const SECRET_NAME_ERE = "KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PAT$|PAT_|PRIVATE";

/** Host-only variables that must never enter model or verification containers. */
export const HOST_ONLY_SECRET_KEYS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "LINEAR_API_KEY",
] as const;

/** Model provider credential variables that must never enter secret-free containers. */
export const PROVIDER_SECRET_KEYS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "ANTIGRAVITY_OAUTH_TOKEN",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
] as const;

const KNOWN_SECRET_KEYS = new Set<string>([...HOST_ONLY_SECRET_KEYS, ...PROVIDER_SECRET_KEYS]);

/** True when `name` is a known host/provider secret variable or matches `SECRET_NAME`. */
export const isSecretEnvKey = (name: string): boolean => KNOWN_SECRET_KEYS.has(name) || SECRET_NAME.test(name);
