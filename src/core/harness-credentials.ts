/**
 * Pure credential exclusivity and container-environment isolation guards.
 *
 * Every harness receives exclusively its own active credential under the exact
 * environment variable name that CLI reads. Ambiguous dual-credential setups
 * (both API key and subscription token set), silent fallbacks between billing
 * modes, unsupported subscription modes (e.g., Antigravity until an unattended
 * path is verified), swapped Claude key/token prefixes, GitHub credentials,
 * and foreign provider/secret variables are all refused before any execution.
 */
import {
  getDefaultRegistry,
  type CredentialMode,
  type HarnessDefinition,
  type HarnessId,
  type HarnessRegistry,
} from "./harness-registry.ts";

/** Environment variable names that look like they hold a secret. */
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PAT\b|PAT_|PRIVATE/i;

/** Equivalent POSIX ERE pattern for container-side isolation probes. */
export const SECRET_NAME_ERE = "KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PAT$|PAT_|PRIVATE";

/** Host-only CI / forge credentials that must never enter a model container. */
export const HOST_ONLY_KEYS: readonly string[] = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
];

/** GitHub App credentials that must remain exclusively on the trusted host. */
export const GITHUB_APP_KEYS: readonly string[] = [
  "SANDCASTLE_APP_CLIENT_ID",
  "SANDCASTLE_APP_PRIVATE_KEY",
  "SANDCASTLE_REVIEW_APP_CLIENT_ID",
  "SANDCASTLE_REVIEW_APP_PRIVATE_KEY",
  "FACTORY_APP_CLIENT_ID",
  "FACTORY_APP_PRIVATE_KEY",
  "FACTORY_REVIEW_APP_CLIENT_ID",
  "FACTORY_REVIEW_APP_PRIVATE_KEY",
];

/** Known provider credential environment variable names across supported harnesses. */
export const KNOWN_PROVIDER_CONTAINER_KEYS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
];

/** True when an environment variable name is a GitHub or CI-token credential. */
export const isGitHubCredentialName = (name: string): boolean =>
  HOST_ONLY_KEYS.includes(name) || GITHUB_APP_KEYS.includes(name) || /^(GH|GITHUB)_/i.test(name);

const hasValue = (value: string | undefined): value is string => value !== undefined && value.trim() !== "";

const CLAUDE_API_KEY_PREFIX = ["sk", "ant", "api"].join("-");
const CLAUDE_OAUTH_TOKEN_PREFIX = ["sk", "ant", "oat"].join("-");

const checkClaudePrefixMismatch = (mode: CredentialMode, value: string): string | undefined => {
  const trimmed = value.trim();
  if (mode === "subscription" && trimmed.startsWith(CLAUDE_API_KEY_PREFIX)) {
    return "credential mismatch: an API key is stored in the subscription token slot";
  }
  if (mode === "api-key" && trimmed.startsWith(CLAUDE_OAUTH_TOKEN_PREFIX)) {
    return "credential mismatch: a subscription token is stored in the API key slot";
  }
  return undefined;
};

/** All container variable names declared by a harness definition. */
export const containerVarsForHarness = (harness: HarnessDefinition): readonly string[] =>
  harness.supportedCredentialModes.flatMap((mode) => {
    const slot = harness.credentials[mode];
    return slot === undefined ? [] : [slot.containerEnvVar];
  });

/** All container and host credential variable names across a registry. */
export const allProviderCredentialNames = (registry: HarnessRegistry = getDefaultRegistry()): readonly string[] => {
  const names = new Set<string>(KNOWN_PROVIDER_CONTAINER_KEYS);
  for (const harness of Object.values(registry.harnesses)) {
    for (const slot of Object.values(harness.credentials)) {
      names.add(slot.containerEnvVar);
      names.add(slot.hostEnvVar);
    }
  }
  return [...names];
};

export type HostCredentialResolution =
  | { readonly ok: true; readonly credentialMode: CredentialMode; readonly env: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly reason: string };

/**
 * Resolves a harness's single container credential from the host environment.
 *
 * Refuses:
 * - unsupported credential modes (for example, Antigravity subscription mode),
 * - ambiguous dual-credential setups (both API key and subscription set on host),
 * - missing requested mode (never silently falls back between subscription and API key),
 * - swapped Claude API key / OAuth token prefixes.
 */
export const resolveHostCredentials = (
  harnessId: HarnessId,
  hostEnv: Readonly<Record<string, string | undefined>>,
  requestedMode?: CredentialMode,
  registry: HarnessRegistry = getDefaultRegistry(),
): HostCredentialResolution => {
  const harness = registry.harnesses[harnessId];
  if (requestedMode !== undefined && !harness.supportedCredentialModes.includes(requestedMode)) {
    return {
      ok: false,
      reason: `unsupported credential mode: harness "${harnessId}" does not support "${requestedMode}" mode (supported: ${harness.supportedCredentialModes.join(", ")})`,
    };
  }

  const presentModes: { readonly mode: CredentialMode; readonly hostEnvVar: string; readonly containerEnvVar: string; readonly value: string }[] = [];
  for (const mode of harness.supportedCredentialModes) {
    const slot = harness.credentials[mode];
    if (slot === undefined) continue;
    const raw = hostEnv[slot.hostEnvVar];
    if (hasValue(raw)) {
      presentModes.push({ mode, hostEnvVar: slot.hostEnvVar, containerEnvVar: slot.containerEnvVar, value: raw });
    }
  }

  if (presentModes.length > 1) {
    const names = presentModes.map((entry) => entry.hostEnvVar).join(" and ");
    return {
      ok: false,
      reason: `ambiguous access: ${names} are both set for "${harnessId}"; keep only one credential so billing mode is never guessed`,
    };
  }

  if (requestedMode !== undefined) {
    const expectedSlot = harness.credentials[requestedMode];
    if (expectedSlot === undefined) {
      return {
        ok: false,
        reason: `unsupported credential mode: harness "${harnessId}" has no credential slot for "${requestedMode}"`,
      };
    }
    const matched = presentModes.find((entry) => entry.mode === requestedMode);
    if (matched === undefined) {
      const otherPresent = presentModes[0];
      if (otherPresent !== undefined) {
        return {
          ok: false,
          reason: `missing access: "${harnessId}" requested "${requestedMode}" mode (${expectedSlot.hostEnvVar}), which is unset; refusing to silently fall back to ${otherPresent.hostEnvVar} (${otherPresent.mode})`,
        };
      }
      return {
        ok: false,
        reason: `missing access: ${expectedSlot.hostEnvVar} is not available for "${harnessId}" (${requestedMode} mode)`,
      };
    }
    if (harnessId === "claude-code") {
      const prefixProblem = checkClaudePrefixMismatch(requestedMode, matched.value);
      if (prefixProblem !== undefined) return { ok: false, reason: prefixProblem };
    }
    return {
      ok: true,
      credentialMode: requestedMode,
      env: { [matched.containerEnvVar]: matched.value },
    };
  }

  const only = presentModes[0];
  if (only === undefined) {
    const expectedVars = harness.supportedCredentialModes
      .map((mode) => harness.credentials[mode]?.hostEnvVar)
      .filter((name): name is string => name !== undefined);
    const list = expectedVars.length === 1 ? expectedVars[0] ?? "" : `neither ${expectedVars.join(" nor ")}`;
    return {
      ok: false,
      reason: `missing access: ${list} is available for "${harnessId}"`,
    };
  }

  if (harnessId === "claude-code") {
    const prefixProblem = checkClaudePrefixMismatch(only.mode, only.value);
    if (prefixProblem !== undefined) return { ok: false, reason: prefixProblem };
  }

  return {
    ok: true,
    credentialMode: only.mode,
    env: { [only.containerEnvVar]: only.value },
  };
};

/**
 * Validates the container environment about to be handed to a harness.
 *
 * Returns one human-readable problem per violation. Key names are checked
 * regardless of value, so even an empty GitHub token or dual provider key is
 * rejected (preventing blank-value host-env fallback in sandbox runtimes).
 */
export const validateContainerEnv = (
  harnessId: HarnessId,
  env: Readonly<Record<string, string>>,
  requestedMode?: CredentialMode,
  registry: HarnessRegistry = getDefaultRegistry(),
): string[] => {
  const harness = registry.harnesses[harnessId];
  const problems: string[] = [];

  if (requestedMode !== undefined && !harness.supportedCredentialModes.includes(requestedMode)) {
    problems.push(
      `Harness "${harnessId}" does not support "${requestedMode}" credential mode (supported: ${harness.supportedCredentialModes.join(", ")}).`,
    );
  }

  const ownContainerVars = containerVarsForHarness(harness);
  const allProviderVars = allProviderCredentialNames(registry);

  for (const name of Object.keys(env)) {
    if (isGitHubCredentialName(name)) {
      problems.push(`${name} is a GitHub credential and must never reach a model container.`);
    } else if (!ownContainerVars.includes(name) && (allProviderVars.includes(name) || SECRET_NAME.test(name))) {
      problems.push(`${name} is not ${harnessId}'s credential and must not reach its container.`);
    }
  }

  const presentOwn = ownContainerVars.filter((name) => name in env);
  if (presentOwn.length > 1) {
    problems.push(
      `${presentOwn.join(" and ")} are both present in ${harnessId}'s container environment; pass exclusively one credential.`,
    );
  } else if (requestedMode !== undefined && harness.supportedCredentialModes.includes(requestedMode)) {
    const expectedSlot = harness.credentials[requestedMode];
    if (expectedSlot !== undefined) {
      const expectedVar = expectedSlot.containerEnvVar;
      const presentOther = presentOwn.find((name) => name !== expectedVar);
      if (presentOther !== undefined) {
        problems.push(
          `${harnessId} requested "${requestedMode}" mode (${expectedVar}), but received ${presentOther}; refusing to silently fall back between credential modes.`,
        );
      } else if (!(expectedVar in env) || !hasValue(env[expectedVar])) {
        problems.push(`${expectedVar} is missing or empty, so ${harnessId} cannot authenticate in "${requestedMode}" mode.`);
      } else if (harnessId === "claude-code") {
        const prefixProblem = checkClaudePrefixMismatch(requestedMode, env[expectedVar]);
        if (prefixProblem !== undefined) problems.push(`${expectedVar}: ${prefixProblem}.`);
      }
    }
  } else if (presentOwn.length === 0) {
    problems.push(`${ownContainerVars.join(" or ")} is missing, so ${harnessId} cannot authenticate.`);
  } else {
    const activeVar = presentOwn[0];
    if (activeVar !== undefined && !hasValue(env[activeVar])) {
      problems.push(`${activeVar} is empty, so ${harnessId} cannot authenticate.`);
    } else if (harnessId === "claude-code" && activeVar !== undefined) {
      const mode: CredentialMode = activeVar === harness.credentials.subscription?.containerEnvVar ? "subscription" : "api-key";
      const prefixProblem = checkClaudePrefixMismatch(mode, env[activeVar] ?? "");
      if (prefixProblem !== undefined) problems.push(`${activeVar}: ${prefixProblem}.`);
    }
  }

  return problems;
};

const listedEnvKeys = (content: string): string[] =>
  content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#") && line.includes("="))
    .map((line) => line.slice(0, line.indexOf("=")).trim())
    .map((key) => key.replace(/^export\s+/, ""));

/**
 * Inspects `.sandcastle/.env` content to ensure no GitHub, provider, or
 * secret-like key names are listed (even with blank values).
 */
export const checkSandboxEnvFile = (
  content: string | undefined,
  registry: HarnessRegistry = getDefaultRegistry(),
): string[] => {
  if (content === undefined) return [];
  const providerVars = allProviderCredentialNames(registry);
  const problems: string[] = [];
  for (const key of listedEnvKeys(content)) {
    if (isGitHubCredentialName(key)) {
      problems.push(`${key} must not be listed in .sandcastle/.env: it would be forwarded into the sandbox.`);
    } else if (providerVars.includes(key)) {
      problems.push(`${key} must not be listed in .sandcastle/.env: provider credentials are injected per role.`);
    } else if (SECRET_NAME.test(key)) {
      problems.push(`${key} looks like a secret and must not be listed in .sandcastle/.env.`);
    }
  }
  return problems;
};
