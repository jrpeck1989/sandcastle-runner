/**
 * Strict per-harness credential planning and container environment isolation.
 *
 * Invariants enforced:
 * 1. Every model container receives at most and at least ONE active credential
 *    belonging exclusively to its own harness.
 * 2. Ambiguous dual credentials (both API key and subscription token set on
 *    the host or in the container) are refused — never silently choosing which
 *    billing account pays.
 * 3. When a role explicitly requests a `credentialMode`, missing that mode's
 *    credential NEVER silently falls back to the other billing mode.
 * 4. GitHub tokens, GitHub App keys, host-only tracker tokens, foreign
 *    provider keys, and any secret-like variable name are refused even when
 *    their value is empty (`""`), because Sandcastle's `resolveEnv` fills
 *    blank values from `process.env`.
 */
import { isAntigravitySubscriptionToken } from "./antigravity-credential.ts";
import { HOST_ONLY_KEYS, isGitHubCredentialName, PROVIDER_KEYS } from "./env-guard.ts";
import {
  getDefaultRegistry,
  type CredentialMode,
  type HarnessCredentialSlot,
  type HarnessId,
  type HarnessRegistry,
} from "./harness-registry.ts";
import { SECRET_NAME } from "./secret-names.ts";

export interface CredentialGuardOptions {
  readonly registry?: HarnessRegistry;
  readonly credentialMode?: CredentialMode;
}

export type CredentialFailureCode =
  | "missing-access"
  | "ambiguous-access"
  | "billing-mode-mismatch"
  | "unsupported-credential-mode"
  | "swapped-credential";

export type CredentialPlan =
  | {
      readonly ok: true;
      readonly mode: CredentialMode;
      readonly containerVar: string;
      readonly hostVar: string;
      readonly env: Readonly<Record<string, string>>;
    }
  | {
      readonly ok: false;
      readonly code: CredentialFailureCode;
      readonly reason: string;
    };

const heldValue = (env: Readonly<Record<string, string | undefined>>, name: string | undefined): string | undefined => {
  if (name === undefined) return undefined;
  const raw = env[name];
  return raw === undefined || raw.trim() === "" ? undefined : raw;
};

/** Returns the container environment variable names valid for a harness. */
export const containerVarsFor = (harness: HarnessId, registry: HarnessRegistry = getDefaultRegistry()): readonly string[] => {
  const definition = registry.harnesses[harness];
  const vars: string[] = [];
  for (const mode of definition.supportedCredentialModes) {
    const slot = definition.credentials[mode];
    if (slot !== undefined && !vars.includes(slot.containerEnvVar)) {
      vars.push(slot.containerEnvVar);
    }
  }
  return vars;
};

/** Returns the host environment variable names valid for a harness. */
export const hostVarsFor = (harness: HarnessId, registry: HarnessRegistry = getDefaultRegistry()): readonly string[] => {
  const definition = registry.harnesses[harness];
  const vars: string[] = [];
  for (const mode of definition.supportedCredentialModes) {
    const slot = definition.credentials[mode];
    if (slot !== undefined && !vars.includes(slot.hostEnvVar)) {
      vars.push(slot.hostEnvVar);
    }
  }
  return vars;
};

/** Returns every host and container provider credential name declared across all harnesses. */
export const allProviderCredentialNames = (registry: HarnessRegistry = getDefaultRegistry()): readonly string[] => {
  const names = new Set<string>(PROVIDER_KEYS);
  for (const definition of Object.values(registry.harnesses)) {
    for (const slot of Object.values(definition.credentials) as (HarnessCredentialSlot | undefined)[]) {
      if (slot === undefined) continue;
      names.add(slot.hostEnvVar);
      names.add(slot.containerEnvVar);
    }
  }
  return [...names];
};

/**
 * Checks known provider credential shapes to catch values pasted into the wrong
 * billing slot before any live request is sent. The returned text never quotes
 * the value.
 */
export const validateProviderCredentialValue = (
  harness: HarnessId,
  mode: CredentialMode,
  value: string,
): string | undefined => {
  const trimmed = value.trim();
  if (trimmed === "") return "credential value is blank";
  if (harness === "claude-code") {
    if (mode === "subscription" && trimmed.startsWith("sk-ant-api")) {
      return "an API key is stored in the subscription token slot";
    }
    if (mode === "api-key" && trimmed.startsWith("sk-ant-oat")) {
      return "a subscription token is stored in the API key slot";
    }
  }
  if (harness === "antigravity") {
    if (mode === "subscription" && trimmed.startsWith("AIza")) {
      return "an API key is stored in the subscription token slot";
    }
    if (mode === "subscription" && !isAntigravitySubscriptionToken(trimmed)) {
      return "the value is not an Antigravity sign-in file (raw or base64-encoded JSON with a token.refresh_token)";
    }
    if (mode === "api-key" && (trimmed.startsWith("{") || isAntigravitySubscriptionToken(trimmed))) {
      return "a subscription token is stored in the API key slot";
    }
  }
  return undefined;
};

/**
 * Builds the container environment for a single harness from `hostEnv`,
 * enforcing strict single-credential exclusivity and zero silent billing fallback.
 */
export const credentialPlan = (
  harness: HarnessId,
  hostEnv: Readonly<Record<string, string | undefined>>,
  options: CredentialGuardOptions = {},
): CredentialPlan => {
  const registry = options.registry ?? getDefaultRegistry();
  const definition = registry.harnesses[harness];
  const requestedMode = options.credentialMode;

  if (requestedMode !== undefined && !definition.supportedCredentialModes.includes(requestedMode)) {
    return {
      ok: false,
      code: "unsupported-credential-mode",
      reason: `unsupported credential mode "${requestedMode}" for ${harness} (supported: ${definition.supportedCredentialModes.join(", ")})`,
    };
  }

  const heldModes: { readonly mode: CredentialMode; readonly slot: HarnessCredentialSlot; readonly value: string }[] = [];
  for (const mode of definition.supportedCredentialModes) {
    const slot = definition.credentials[mode];
    if (slot === undefined) continue;
    const value = heldValue(hostEnv, slot.hostEnvVar);
    if (value !== undefined) {
      heldModes.push({ mode, slot, value });
    }
  }

  if (heldModes.length > 1) {
    const varNames = heldModes.map((entry) => entry.slot.hostEnvVar).join(" and ");
    return {
      ok: false,
      code: "ambiguous-access",
      reason: `ambiguous access: ${varNames} are both set for ${harness}, so keep only one to avoid silent billing selection`,
    };
  }

  if (requestedMode !== undefined) {
    const requestedSlot = definition.credentials[requestedMode];
    if (requestedSlot === undefined) {
      return {
        ok: false,
        code: "unsupported-credential-mode",
        reason: `harness "${harness}" has no credential slot configured for mode "${requestedMode}"`,
      };
    }
    const active = heldModes[0];
    if (active === undefined) {
      return {
        ok: false,
        code: "missing-access",
        reason: `missing access: ${requestedSlot.hostEnvVar} (${requestedMode}) is not available to the orchestrator`,
      };
    }
    if (active.mode !== requestedMode) {
      return {
        ok: false,
        code: "billing-mode-mismatch",
        reason: `missing access: requested ${requestedMode} (${requestedSlot.hostEnvVar}) for ${harness}, but only ${active.mode} (${active.slot.hostEnvVar}) is set; no silent billing fallback is allowed`,
      };
    }
    const prefixProblem = validateProviderCredentialValue(harness, active.mode, active.value);
    if (prefixProblem !== undefined) {
      return {
        ok: false,
        code: "swapped-credential",
        reason: `invalid ${harness} credential in ${active.slot.hostEnvVar}: ${prefixProblem}`,
      };
    }
    return {
      ok: true,
      mode: active.mode,
      containerVar: active.slot.containerEnvVar,
      hostVar: active.slot.hostEnvVar,
      env: { [active.slot.containerEnvVar]: active.value },
    };
  }

  const active = heldModes[0];
  if (active === undefined) {
    const vars = hostVarsFor(harness, registry);
    const reason =
      vars.length === 1
        ? `missing access: ${vars[0] ?? harness} is not available to the orchestrator`
        : `missing access: neither ${vars.join(" nor ")} is available to the orchestrator`;
    return { ok: false, code: "missing-access", reason };
  }

  const prefixProblem = validateProviderCredentialValue(harness, active.mode, active.value);
  if (prefixProblem !== undefined) {
    return {
      ok: false,
      code: "swapped-credential",
      reason: `invalid ${harness} credential in ${active.slot.hostEnvVar}: ${prefixProblem}`,
    };
  }

  return {
    ok: true,
    mode: active.mode,
    containerVar: active.slot.containerEnvVar,
    hostVar: active.slot.hostEnvVar,
    env: { [active.slot.containerEnvVar]: active.value },
  };
};

/**
 * Checks an environment map about to be handed to a model container.
 * Key names are checked regardless of value so even blank-valued GitHub,
 * host-only, foreign provider, or secret-like variables are refused.
 */
export const checkContainerEnv = (
  harness: HarnessId,
  env: Readonly<Record<string, string>>,
  options: CredentialGuardOptions = {},
): string[] => {
  const registry = options.registry ?? getDefaultRegistry();
  const definition = registry.harnesses[harness];
  const own = containerVarsFor(harness, registry);
  const allProviders = new Set<string>(allProviderCredentialNames(registry));
  const problems: string[] = [];

  for (const [name, value] of Object.entries(env)) {
    if (isGitHubCredentialName(name)) {
      problems.push(`${name} is a host-only or GitHub credential and must never reach a model container.`);
      continue;
    }
    if (!own.includes(name) && (allProviders.has(name) || SECRET_NAME.test(name))) {
      problems.push(`${name} is not ${harness}'s credential and must not reach its container.`);
      continue;
    }
    if (own.includes(name) && value.trim() === "") {
      problems.push(`${name} is blank; blank container variables can trigger host-env fallback and are forbidden.`);
    }
  }

  const held = own.filter((name) => name in env);
  if (held.length === 0) {
    problems.push(`${own.join(" or ")} is missing, so ${harness} cannot authenticate.`);
  } else if (held.length > 1) {
    problems.push(`${held.join(" and ")} are both set, so ${harness} must receive only one credential.`);
  } else if (options.credentialMode !== undefined) {
    const expectedSlot = definition.credentials[options.credentialMode];
    if (expectedSlot === undefined) {
      problems.push(`${harness} does not support credential mode "${options.credentialMode}".`);
    } else if (held[0] !== expectedSlot.containerEnvVar) {
      problems.push(
        `${expectedSlot.containerEnvVar} is required for ${harness} credential mode "${options.credentialMode}", but received ${held[0] ?? "none"}.`,
      );
    }
  }

  return problems;
};

/**
 * Checks an environment map for a secret-free container (such as a verification
 * container running project checks/tests). Refuses every GitHub, host-only,
 * provider, and secret-like variable name regardless of value.
 */
export const checkSecretFreeEnv = (
  env: Readonly<Record<string, string>>,
  registry: HarnessRegistry = getDefaultRegistry(),
): string[] => {
  const hostOnlySet = new Set<string>(HOST_ONLY_KEYS);
  const allProviders = new Set<string>(allProviderCredentialNames(registry));
  const problems: string[] = [];

  for (const name of Object.keys(env)) {
    if (isGitHubCredentialName(name) || hostOnlySet.has(name)) {
      problems.push(`${name} must never enter a secret-free container.`);
    } else if (allProviders.has(name) || SECRET_NAME.test(name)) {
      problems.push(`${name} looks like a credential or secret and must never enter a secret-free container.`);
    }
  }

  return problems;
};
