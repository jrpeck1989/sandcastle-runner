/**
 * Checks `.sandcastle/.env` and host-only / provider environment key rules
 * before any sandbox starts.
 *
 * Sandcastle forwards every key listed in `.sandcastle/.env` into the sandbox
 * and fills blank values from `process.env` via `resolveEnv`. Therefore every
 * forbidden or secret-like key name is refused regardless of value — including
 * blank (`KEY=`) and shell-style (`export KEY=`) lines.
 */
import { getDefaultRegistry, type HarnessCredentialSlot, type HarnessRegistry } from "./harness-registry.ts";
import { SECRET_NAME } from "./secret-names.ts";

/** Host-only tokens that must never enter any sandbox container. */
export const HOST_ONLY_KEYS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "LINEAR_API_KEY",
] as const;

/** GitHub App credentials held only by trusted host/publish/report jobs. */
export const GITHUB_APP_KEYS = [
  "SANDCASTLE_APP_CLIENT_ID",
  "SANDCASTLE_APP_PRIVATE_KEY",
  "SANDCASTLE_REVIEW_APP_CLIENT_ID",
  "SANDCASTLE_REVIEW_APP_PRIVATE_KEY",
  "FACTORY_APP_CLIENT_ID",
  "FACTORY_APP_PRIVATE_KEY",
  "FACTORY_REVIEW_APP_CLIENT_ID",
  "FACTORY_REVIEW_APP_PRIVATE_KEY",
] as const;

/** Provider credential container variables across all supported harnesses. */
export const PROVIDER_KEYS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "GEMINI_API_KEY",
  "ANTIGRAVITY_OAUTH_TOKEN",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
] as const;

export const isGitHubCredentialName = (name: string): boolean =>
  (HOST_ONLY_KEYS as readonly string[]).includes(name) ||
  (GITHUB_APP_KEYS as readonly string[]).includes(name) ||
  /^(GH|GITHUB)_/i.test(name);

interface EnvAssignment {
  readonly key: string;
  readonly value: string;
}

/**
 * Mirrors Sandcastle's `parseEnvFile` tokenization while also stripping any
 * leading `export ` prefix so shell-style `.env` files cannot slip past the
 * guard. Blank values remain empty strings (`""`).
 */
const parseEnvAssignments = (content: string): EnvAssignment[] => {
  const assignments: EnvAssignment[] = [];
  for (const rawLine of content.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;

    const rawKey = trimmed.slice(0, eqIndex).trim();
    const key = rawKey.replace(/^export\s+/, "").trim();
    if (key === "") continue;

    let value = trimmed.slice(eqIndex + 1).trim();
    const isDoubleQuoted = value.length >= 2 && value.startsWith('"') && value.endsWith('"');
    const isSingleQuoted = value.length >= 2 && value.startsWith("'") && value.endsWith("'");
    if (isDoubleQuoted || isSingleQuoted) {
      value = value.slice(1, -1);
    }
    if (isDoubleQuoted) {
      value = value.replace(/\\([nrt\\])/g, (_match, ch: string) => {
        if (ch === "n") return "\n";
        if (ch === "r") return "\r";
        if (ch === "t") return "\t";
        return ch;
      });
    }
    assignments.push({ key, value });
  }
  return assignments;
};

/** Extracts every key name listed in `.sandcastle/.env` content, including blank-valued keys. */
export const extractEnvKeys = (content: string): string[] => parseEnvAssignments(content).map(({ key }) => key);

/** Extracts key/value pairs from `.sandcastle/.env` content (last assignment wins on duplicate keys). */
export const extractEnvValues = (content: string): Record<string, string> => {
  const values: Record<string, string> = {};
  for (const { key, value } of parseEnvAssignments(content)) {
    values[key] = value;
  }
  return values;
};

/**
 * Validates `.sandcastle/.env` content. Provider credentials are injected per
 * role programmatically by the runner, so NO host-only, GitHub App, provider,
 * or secret-like key belongs in `.sandcastle/.env`.
 */
export const checkSandboxEnvFile = (
  content: string | undefined,
  registry: HarnessRegistry = getDefaultRegistry(),
): string[] => {
  if (content === undefined) return [];
  const problems: string[] = [];
  const hostOnlySet = new Set<string>(HOST_ONLY_KEYS);
  const githubAppSet = new Set<string>(GITHUB_APP_KEYS);
  const providerSet = new Set<string>(PROVIDER_KEYS);
  for (const definition of Object.values(registry.harnesses)) {
    for (const slot of Object.values(definition.credentials) as (HarnessCredentialSlot | undefined)[]) {
      if (slot === undefined) continue;
      providerSet.add(slot.hostEnvVar);
      providerSet.add(slot.containerEnvVar);
    }
  }

  for (const key of extractEnvKeys(content)) {
    if (hostOnlySet.has(key) || githubAppSet.has(key) || /^(GH|GITHUB)_/i.test(key)) {
      problems.push(`${key} must not be listed in .sandcastle/.env: it would be forwarded into every sandbox.`);
    } else if (providerSet.has(key)) {
      problems.push(
        `${key} must not be listed in .sandcastle/.env: provider credentials are injected per role via the credential guard.`,
      );
    } else if (SECRET_NAME.test(key)) {
      problems.push(`${key} looks like a secret and must not be listed in .sandcastle/.env.`);
    }
  }
  return problems;
};
