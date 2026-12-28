/**
 * Pure credential exclusivity and container-environment isolation guards.
 *
 * Every harness receives exclusively its own active credential under the exact
 * environment variable name that CLI reads. Ambiguous dual-credential setups
 * (both API key and subscription token set), silent fallbacks between billing
 * modes, unsupported credential modes, API keys and subscription tokens stored in
 * each other's slots, GitHub credentials, and foreign provider/secret variables
 * are all refused before any execution.
 */
import { allProviderCredentialNames, validateProviderCredentialValue } from "./credential-guard.ts";
import {
  checkSandboxEnvFile,
  GITHUB_APP_KEYS,
  HOST_ONLY_KEYS,
  isGitHubCredentialName,
} from "./env-guard.ts";
import {
  getDefaultRegistry,
  type CredentialMode,
  type HarnessDefinition,
  type HarnessId,
  type HarnessRegistry,
} from "./harness-registry.ts";
import { SECRET_NAME, SECRET_NAME_ERE } from "./secret-names.ts";

export {
  allProviderCredentialNames,
  checkSandboxEnvFile,
  GITHUB_APP_KEYS,
  HOST_ONLY_KEYS,
  isGitHubCredentialName,
  SECRET_NAME,
  SECRET_NAME_ERE,
};

/** Known provider credential environment variable names across supported harnesses. */
export const KNOWN_PROVIDER_CONTAINER_KEYS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "GEMINI_API_KEY",
  "ANTIGRAVITY_OAUTH_TOKEN",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
];

const hasValue = (value: string | undefined): value is string => value !== undefined && value.trim() !== "";

const checkCredentialMismatch = (harness: HarnessId, mode: CredentialMode, value: string): string | undefined => {
  const problem = validateProviderCredentialValue(harness, mode, value);
  return problem === undefined ? undefined : `credential mismatch: ${problem}`;
};

/** All container variable names declared by a harness definition. */
export const containerVarsForHarness = (harness: HarnessDefinition): readonly string[] =>
  harness.supportedCredentialModes.flatMap((mode) => {
    const slot = harness.credentials[mode];
    return slot === undefined ? [] : [slot.containerEnvVar];
  });

export type HostCredentialResolution =
  | { readonly ok: true; readonly credentialMode: CredentialMode; readonly env: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly reason: string };

/**
 * Resolves a harness's single container credential from the host environment.
 *
 * Refuses:
 * - unsupported credential modes (for example, OpenCode subscription mode),
 * - ambiguous dual-credential setups (both API key and subscription set on host),
 * - missing requested mode (never silently falls back between subscription and API key),
 * - swapped or malformed API keys and subscription tokens.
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
    const mismatch = checkCredentialMismatch(harnessId, requestedMode, matched.value);
    if (mismatch !== undefined) return { ok: false, reason: mismatch };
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

  const mismatch = checkCredentialMismatch(harnessId, only.mode, only.value);
  if (mismatch !== undefined) return { ok: false, reason: mismatch };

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
      } else {
        const mismatch = checkCredentialMismatch(harnessId, requestedMode, env[expectedVar]);
        if (mismatch !== undefined) problems.push(`${expectedVar}: ${mismatch}.`);
      }
    }
  } else if (presentOwn.length === 0) {
    problems.push(`${ownContainerVars.join(" or ")} is missing, so ${harnessId} cannot authenticate.`);
  } else {
    const activeVar = presentOwn[0];
    if (activeVar !== undefined && !hasValue(env[activeVar])) {
      problems.push(`${activeVar} is empty, so ${harnessId} cannot authenticate.`);
    } else if (activeVar !== undefined) {
      const mode: CredentialMode = activeVar === harness.credentials.subscription?.containerEnvVar ? "subscription" : "api-key";
      const mismatch = checkCredentialMismatch(harnessId, mode, env[activeVar] ?? "");
      if (mismatch !== undefined) problems.push(`${activeVar}: ${mismatch}.`);
    }
  }

  return problems;
};
