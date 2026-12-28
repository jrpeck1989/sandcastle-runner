/**
 * Versioned, data-driven harness and model registry.
 *
 * Consuming projects can override model IDs, add presets, or update
 * verified-capability metadata through config without modifying runner code.
 * Structural invariants — notably keeping the independent reviewer on a
 * distinct underlying model from the implementer and fixer when
 * `requireDistinctReviewer` is enabled — remain enforced here in pure code.
 */
import defaultRegistryJson from "../data/default-registry.json" with { type: "json" };
import { describeValue, isPositiveInteger, isPositiveNumber, isRecord } from "./primitives.ts";

export const REGISTRY_VERSION = 1 as const;

export const ROLES = ["implement", "review", "fix", "pr-writer"] as const;
export type Role = (typeof ROLES)[number];

export const REQUIRED_ROLES = ["implement", "review", "fix"] as const;
export type RequiredRole = (typeof REQUIRED_ROLES)[number];

export const HARNESS_IDS = ["claude-code", "codex", "antigravity", "opencode"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export const CREDENTIAL_MODES = ["subscription", "api-key"] as const;
export type CredentialMode = (typeof CREDENTIAL_MODES)[number];

export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const EFFORT_SUPPORT_LEVELS = ["supported", "unverified", "unsupported"] as const;
export type EffortSupportLevel = (typeof EFFORT_SUPPORT_LEVELS)[number];

export const STRUCTURED_OUTPUT_MODES = ["native-json-schema", "tagged-json"] as const;
export type StructuredOutputMode = (typeof STRUCTURED_OUTPUT_MODES)[number];

export const PR_COPY_MODES = ["deterministic", "llm"] as const;
export type PrCopyMode = (typeof PR_COPY_MODES)[number];

export interface ExecutionLimits {
  readonly timeoutMs: number;
  readonly maxTurns: number;
  readonly maxBudgetUsd: number;
}

export interface HarnessCredentialSlot {
  readonly containerEnvVar: string;
  readonly hostEnvVar: string;
  /** Hosts this mode talks to, when they differ from the harness's `defaultEgressHosts`. */
  readonly egressHosts?: readonly string[];
}

export interface LimitEnforcement {
  readonly timeout: "orchestrator-abort" | "client-flag";
  readonly maxTurns: "client-flag" | "not-supported";
  readonly maxBudgetUsd: "client-flag" | "not-supported";
}

export interface HarnessDefinition {
  readonly id: HarnessId;
  readonly label: string;
  readonly liveSupported: boolean;
  readonly supportedCredentialModes: readonly CredentialMode[];
  readonly defaultCredentialMode: CredentialMode;
  readonly credentials: Readonly<Partial<Record<CredentialMode, HarnessCredentialSlot>>>;
  readonly effortSupport: EffortSupportLevel;
  readonly limitEnforcement: LimitEnforcement;
  readonly structuredOutput: StructuredOutputMode;
  readonly defaultEgressHosts: readonly string[];
}

export interface ModelPreset {
  readonly key: string;
  readonly label: string;
  readonly harness: HarnessId;
  readonly modelId: string;
  readonly underlyingModel?: string;
  readonly verified: boolean;
  readonly allowedRoles: readonly Role[];
  readonly defaultEffort?: ReasoningEffort;
}

export interface HarnessRegistry {
  readonly registryVersion: typeof REGISTRY_VERSION;
  readonly harnesses: Readonly<Record<HarnessId, HarnessDefinition>>;
  readonly models: Readonly<Record<string, ModelPreset>>;
  readonly defaultRolePresets: Readonly<Record<Role, string>>;
  /** Optional per-implementer-harness default `pr-writer` preset mapping. */
  readonly defaultPrWriterPresets?: Readonly<Partial<Record<HarnessId, string>>>;
  readonly defaultRoleLimits: Readonly<Record<Role, ExecutionLimits>>;
  readonly defaultRoleEffort: Readonly<Partial<Record<Role, ReasoningEffort>>>;
}

export interface HarnessOverride {
  readonly label?: string;
  readonly liveSupported?: boolean;
  readonly supportedCredentialModes?: readonly CredentialMode[];
  readonly defaultCredentialMode?: CredentialMode;
  readonly effortSupport?: EffortSupportLevel;
  readonly defaultEgressHosts?: readonly string[];
}

export interface ModelPresetOverride {
  readonly label?: string;
  readonly harness?: HarnessId;
  readonly modelId?: string;
  readonly underlyingModel?: string;
  readonly verified?: boolean;
  readonly allowedRoles?: readonly Role[];
  readonly defaultEffort?: ReasoningEffort;
}

export interface RegistryOverrides {
  readonly harnesses?: Readonly<Partial<Record<HarnessId, HarnessOverride>>>;
  readonly models?: Readonly<Record<string, ModelPresetOverride>>;
  readonly defaultRolePresets?: Readonly<Partial<Record<Role, string>>>;
}

export interface HarnessCapabilityPolicy {
  readonly enabled?: boolean;
  readonly liveSupported?: boolean;
  readonly allowedCredentialModes?: readonly CredentialMode[];
}

export interface ModelVerificationEntry {
  readonly verified: boolean;
  readonly verifiedAt?: string;
  readonly notes?: string;
}

export interface VerifiedCapabilitiesConfig {
  readonly requireVerifiedModels?: boolean;
  readonly harnesses?: Readonly<Partial<Record<HarnessId, HarnessCapabilityPolicy>>>;
  readonly models?: Readonly<Record<string, ModelVerificationEntry>>;
}

export interface RoleInputConfig {
  readonly preset?: string;
  readonly harness?: HarnessId;
  readonly model?: string;
  readonly underlyingModel?: string;
  readonly effort?: ReasoningEffort;
  readonly credentialMode?: CredentialMode;
  readonly limits?: Readonly<Partial<ExecutionLimits>>;
}

export interface ResolvedRoleAssignment {
  readonly role: Role;
  readonly preset?: string;
  readonly harness: HarnessId;
  readonly modelId: string;
  readonly underlyingModel: string;
  readonly verified: boolean;
  readonly effort?: ReasoningEffort;
  readonly effortSupport: EffortSupportLevel | "not-requested";
  readonly credentialMode: CredentialMode;
  readonly limits: ExecutionLimits;
}

export interface ResolvedRoleAssignments {
  readonly implement: ResolvedRoleAssignment;
  readonly review: ResolvedRoleAssignment;
  readonly fix: ResolvedRoleAssignment;
  readonly "pr-writer"?: ResolvedRoleAssignment;
}

export type RegistryIssueCode =
  | "REGISTRY_INVALID_ROOT"
  | "REGISTRY_UNSUPPORTED_VERSION"
  | "REGISTRY_MISSING_HARNESS"
  | "REGISTRY_INVALID_HARNESS"
  | "REGISTRY_INVALID_PRESET"
  | "REGISTRY_INVALID_MODEL_ID"
  | "REGISTRY_INVALID_DEFAULTS"
  | "CONFIG_UNKNOWN_PRESET"
  | "CONFIG_UNKNOWN_HARNESS"
  | "CONFIG_INVALID_MODEL_ID"
  | "CONFIG_ROLE_MODEL_DISALLOWED"
  | "CONFIG_HARNESS_DISABLED"
  | "CONFIG_CREDENTIAL_MODE_UNSUPPORTED"
  | "CONFIG_UNVERIFIED_MODEL"
  | "CONFIG_REVIEWER_NOT_DISTINCT"
  | "CONFIG_INVALID_LIMITS";

export interface RegistryIssue {
  readonly code: RegistryIssueCode;
  readonly path: string;
  readonly message: string;
}

export type RegistryParseResult =
  | { readonly ok: true; readonly registry: HarnessRegistry }
  | { readonly ok: false; readonly issues: readonly RegistryIssue[] };

export interface RoleResolutionRequest {
  readonly roles: Readonly<Partial<Record<Role, RoleInputConfig | undefined>>>;
  readonly requireDistinctReviewer: boolean;
  readonly prCopyMode: PrCopyMode;
  readonly verifiedCapabilities?: VerifiedCapabilitiesConfig;
}

export type RoleResolutionResult =
  | { readonly ok: true; readonly assignments: ResolvedRoleAssignments }
  | { readonly ok: false; readonly issues: readonly RegistryIssue[] };

const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127}$/;
const PRESET_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENV_VAR_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export const isRole = (value: unknown): value is Role => typeof value === "string" && (ROLES as readonly string[]).includes(value);

export const isHarnessId = (value: unknown): value is HarnessId =>
  typeof value === "string" && (HARNESS_IDS as readonly string[]).includes(value);

export const isCredentialMode = (value: unknown): value is CredentialMode =>
  typeof value === "string" && (CREDENTIAL_MODES as readonly string[]).includes(value);

export const isReasoningEffort = (value: unknown): value is ReasoningEffort =>
  typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value);

export const isValidModelId = (value: unknown): value is string =>
  typeof value === "string" && MODEL_ID_PATTERN.test(value);

export const isValidLimits = (limits: ExecutionLimits): boolean =>
  isPositiveNumber(limits.timeoutMs) && isPositiveInteger(limits.maxTurns) && isPositiveNumber(limits.maxBudgetUsd);

const KNOWN_ROUTING_PREFIXES = new Set([
  "openrouter",
  "anthropic",
  "openai",
  "google",
  "gemini",
  "deepseek",
  "x-ai",
  "xai",
  "meta-llama",
  "mistralai",
  "qwen",
  "cohere",
  "vertex",
  "bedrock",
  "azure",
]);

const EFFORT_OR_VARIANT_TAGS = new Set(["low", "medium", "high", "xhigh", "max", "thinking", "free", "beta", "exacto", "nitro"]);

/**
 * Normalizes a model ID into its canonical underlying model identity so
 * `requireDistinctReviewer` catches the same underlying model across
 * harnesses, provider/routing prefixes, context-window tags, dated snapshots,
 * effort/variant suffixes, and dot-vs-hyphen minor version differences.
 */
export const canonicalUnderlyingModel = (modelId: string, explicitUnderlying?: string): string => {
  const source = (explicitUnderlying ?? modelId).trim().toLowerCase();
  if (source === "") return "";

  // Strip provider/routing prefixes (e.g., "openrouter/anthropic/claude-opus-5.5" -> "claude-opus-5.5").
  const segments = source.split("/").filter((segment) => segment.length > 0);
  while (segments.length > 1 && KNOWN_ROUTING_PREFIXES.has(segments[0] ?? "")) {
    segments.shift();
  }
  let normalized = segments.join("/");

  // Strip context-window brackets (e.g., "[1m]").
  normalized = normalized.replace(/\[[^\]]*\]$/, "");

  // Iteratively strip trailing variant/effort tags (":high", ":free", "-high", "-xhigh")
  // and trailing dated snapshots ("-20261101", "-2026-11-01").
  let changed = true;
  while (changed) {
    changed = false;
    const colonIndex = normalized.lastIndexOf(":");
    if (colonIndex > 0) {
      const suffix = normalized.slice(colonIndex + 1);
      if (EFFORT_OR_VARIANT_TAGS.has(suffix)) {
        normalized = normalized.slice(0, colonIndex);
        changed = true;
        continue;
      }
    }
    const datedIso = /-\d{4}-\d{2}-\d{2}$/;
    if (datedIso.test(normalized)) {
      normalized = normalized.replace(datedIso, "");
      changed = true;
      continue;
    }
    const datedCompact = /-\d{8}$/;
    if (datedCompact.test(normalized)) {
      normalized = normalized.replace(datedCompact, "");
      changed = true;
      continue;
    }
    const effortDash = /-(low|medium|high|xhigh|max)$/;
    if (effortDash.test(normalized)) {
      normalized = normalized.replace(effortDash, "");
      changed = true;
    }
  }

  // Normalize minor version separators between digits (e.g. "5.5" -> "5-5").
  normalized = normalized.replace(/(\d)\.(\d)/g, "$1-$2");
  return normalized;
};

/** True when two model identifiers resolve to the same underlying model. */
export const sameUnderlyingModel = (left: string, right: string): boolean => {
  const a = canonicalUnderlyingModel(left);
  const b = canonicalUnderlyingModel(right);
  return a !== "" && a === b;
};

/**
 * True when a live harness's reported answering model matches the requested
 * model ID (normalising routing prefixes, context suffixes, dated snapshots,
 * effort suffixes, and dot/hyphen minor version formatting).
 */
export const matchesRequestedModel = (requested: string, reported: string): boolean => sameUnderlyingModel(requested, reported);

const parseLimits = (raw: unknown, path: string, issues: RegistryIssue[]): ExecutionLimits | undefined => {
  if (!isRecord(raw)) {
    issues.push({ code: "REGISTRY_INVALID_DEFAULTS", path, message: "Role limits must be an object." });
    return undefined;
  }
  const { timeoutMs, maxTurns, maxBudgetUsd } = raw;
  if (!isPositiveNumber(timeoutMs) || !isPositiveInteger(maxTurns) || !isPositiveNumber(maxBudgetUsd)) {
    issues.push({
      code: "REGISTRY_INVALID_DEFAULTS",
      path,
      message: "Role limits require positive timeoutMs, positive integer maxTurns, and positive maxBudgetUsd.",
    });
    return undefined;
  }
  return { timeoutMs, maxTurns, maxBudgetUsd };
};

const isHostList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((host) => typeof host === "string" && HOSTNAME_PATTERN.test(host));

const parseHarnessDefinition = (id: HarnessId, raw: unknown, issues: RegistryIssue[]): HarnessDefinition | undefined => {
  const path = `harnesses.${id}`;
  if (!isRecord(raw)) {
    issues.push({ code: "REGISTRY_INVALID_HARNESS", path, message: `Harness "${id}" must be an object.` });
    return undefined;
  }
  if (typeof raw.label !== "string" || raw.label.trim() === "") {
    issues.push({ code: "REGISTRY_INVALID_HARNESS", path: `${path}.label`, message: `Harness "${id}" requires a non-empty label.` });
    return undefined;
  }
  if (typeof raw.liveSupported !== "boolean") {
    issues.push({ code: "REGISTRY_INVALID_HARNESS", path: `${path}.liveSupported`, message: `"liveSupported" must be a boolean.` });
    return undefined;
  }
  if (!Array.isArray(raw.supportedCredentialModes) || raw.supportedCredentialModes.length === 0) {
    issues.push({
      code: "REGISTRY_INVALID_HARNESS",
      path: `${path}.supportedCredentialModes`,
      message: `"supportedCredentialModes" must be a non-empty array.`,
    });
    return undefined;
  }
  const supportedCredentialModes: CredentialMode[] = [];
  for (const mode of raw.supportedCredentialModes) {
    if (!isCredentialMode(mode)) {
      issues.push({
        code: "REGISTRY_INVALID_HARNESS",
        path: `${path}.supportedCredentialModes`,
        message: `Unsupported credential mode "${String(mode)}".`,
      });
      return undefined;
    }
    supportedCredentialModes.push(mode);
  }
  if (!isCredentialMode(raw.defaultCredentialMode) || !supportedCredentialModes.includes(raw.defaultCredentialMode)) {
    issues.push({
      code: "REGISTRY_INVALID_HARNESS",
      path: `${path}.defaultCredentialMode`,
      message: `"defaultCredentialMode" must be one of the harness's supported credential modes.`,
    });
    return undefined;
  }
  if (!isRecord(raw.credentials)) {
    issues.push({ code: "REGISTRY_INVALID_HARNESS", path: `${path}.credentials`, message: `"credentials" must be an object.` });
    return undefined;
  }
  const credentials: Partial<Record<CredentialMode, HarnessCredentialSlot>> = {};
  for (const mode of supportedCredentialModes) {
    const slot = raw.credentials[mode];
    if (
      !isRecord(slot) ||
      typeof slot.containerEnvVar !== "string" ||
      !ENV_VAR_PATTERN.test(slot.containerEnvVar) ||
      typeof slot.hostEnvVar !== "string" ||
      !ENV_VAR_PATTERN.test(slot.hostEnvVar)
    ) {
      issues.push({
        code: "REGISTRY_INVALID_HARNESS",
        path: `${path}.credentials.${mode}`,
        message: `Credential slot "${mode}" must define valid containerEnvVar and hostEnvVar names.`,
      });
      return undefined;
    }
    if (slot.egressHosts !== undefined && !isHostList(slot.egressHosts)) {
      issues.push({
        code: "REGISTRY_INVALID_HARNESS",
        path: `${path}.credentials.${mode}.egressHosts`,
        message: `"egressHosts" must be an array of valid hostnames.`,
      });
      return undefined;
    }
    credentials[mode] = {
      containerEnvVar: slot.containerEnvVar,
      hostEnvVar: slot.hostEnvVar,
      ...(slot.egressHosts !== undefined ? { egressHosts: [...slot.egressHosts] } : {}),
    };
  }
  if (typeof raw.effortSupport !== "string" || !(EFFORT_SUPPORT_LEVELS as readonly string[]).includes(raw.effortSupport)) {
    issues.push({ code: "REGISTRY_INVALID_HARNESS", path: `${path}.effortSupport`, message: `Invalid effortSupport value.` });
    return undefined;
  }
  if (!isRecord(raw.limitEnforcement)) {
    issues.push({ code: "REGISTRY_INVALID_HARNESS", path: `${path}.limitEnforcement`, message: `"limitEnforcement" must be an object.` });
    return undefined;
  }
  const { timeout, maxTurns, maxBudgetUsd } = raw.limitEnforcement;
  if (
    (timeout !== "orchestrator-abort" && timeout !== "client-flag") ||
    (maxTurns !== "client-flag" && maxTurns !== "not-supported") ||
    (maxBudgetUsd !== "client-flag" && maxBudgetUsd !== "not-supported")
  ) {
    issues.push({ code: "REGISTRY_INVALID_HARNESS", path: `${path}.limitEnforcement`, message: `Invalid limitEnforcement values.` });
    return undefined;
  }
  if (typeof raw.structuredOutput !== "string" || !(STRUCTURED_OUTPUT_MODES as readonly string[]).includes(raw.structuredOutput)) {
    issues.push({ code: "REGISTRY_INVALID_HARNESS", path: `${path}.structuredOutput`, message: `Invalid structuredOutput mode.` });
    return undefined;
  }
  if (!isHostList(raw.defaultEgressHosts)) {
    issues.push({
      code: "REGISTRY_INVALID_HARNESS",
      path: `${path}.defaultEgressHosts`,
      message: `"defaultEgressHosts" must be an array of valid hostnames.`,
    });
    return undefined;
  }
  return {
    id,
    label: raw.label.trim(),
    liveSupported: raw.liveSupported,
    supportedCredentialModes,
    defaultCredentialMode: raw.defaultCredentialMode,
    credentials,
    effortSupport: raw.effortSupport as EffortSupportLevel,
    limitEnforcement: { timeout, maxTurns, maxBudgetUsd },
    structuredOutput: raw.structuredOutput as StructuredOutputMode,
    defaultEgressHosts: [...raw.defaultEgressHosts],
  };
};

/** Parses and validates a versioned harness & model registry JSON payload. */
export const parseRegistry = (raw: unknown): RegistryParseResult => {
  const issues: RegistryIssue[] = [];
  if (!isRecord(raw)) {
    return { ok: false, issues: [{ code: "REGISTRY_INVALID_ROOT", path: "", message: "Registry must be a JSON object." }] };
  }
  if (raw.registryVersion !== REGISTRY_VERSION) {
    issues.push({
      code: "REGISTRY_UNSUPPORTED_VERSION",
      path: "registryVersion",
      message: `Unsupported registryVersion "${String(raw.registryVersion)}". Expected ${REGISTRY_VERSION}.`,
    });
  }

  const harnesses: Partial<Record<HarnessId, HarnessDefinition>> = {};
  if (!isRecord(raw.harnesses)) {
    issues.push({ code: "REGISTRY_INVALID_HARNESS", path: "harnesses", message: '"harnesses" must be an object.' });
  } else {
    for (const id of HARNESS_IDS) {
      if (!(id in raw.harnesses)) {
        issues.push({ code: "REGISTRY_MISSING_HARNESS", path: `harnesses.${id}`, message: `Required harness "${id}" is missing.` });
        continue;
      }
      const parsed = parseHarnessDefinition(id, raw.harnesses[id], issues);
      if (parsed !== undefined) harnesses[id] = parsed;
    }
  }

  const models: Record<string, ModelPreset> = {};
  if (!isRecord(raw.models)) {
    issues.push({ code: "REGISTRY_INVALID_PRESET", path: "models", message: '"models" must be an object.' });
  } else {
    for (const [key, entry] of Object.entries(raw.models)) {
      const path = `models.${key}`;
      if (!PRESET_KEY_PATTERN.test(key)) {
        issues.push({ code: "REGISTRY_INVALID_PRESET", path, message: `Preset key "${key}" has invalid format.` });
        continue;
      }
      if (!isRecord(entry)) {
        issues.push({ code: "REGISTRY_INVALID_PRESET", path, message: `Model preset "${key}" must be an object.` });
        continue;
      }
      if (typeof entry.label !== "string" || entry.label.trim() === "") {
        issues.push({ code: "REGISTRY_INVALID_PRESET", path: `${path}.label`, message: `Model preset "${key}" requires a label.` });
        continue;
      }
      if (!isHarnessId(entry.harness)) {
        issues.push({ code: "REGISTRY_INVALID_PRESET", path: `${path}.harness`, message: `Unknown harness "${String(entry.harness)}".` });
        continue;
      }
      if (!isValidModelId(entry.modelId)) {
        issues.push({ code: "REGISTRY_INVALID_MODEL_ID", path: `${path}.modelId`, message: `Invalid model ID "${String(entry.modelId)}".` });
        continue;
      }
      if (entry.underlyingModel !== undefined && !isValidModelId(entry.underlyingModel)) {
        issues.push({
          code: "REGISTRY_INVALID_MODEL_ID",
          path: `${path}.underlyingModel`,
          message: `Invalid underlyingModel "${describeValue(entry.underlyingModel)}".`,
        });
        continue;
      }
      if (typeof entry.verified !== "boolean") {
        issues.push({ code: "REGISTRY_INVALID_PRESET", path: `${path}.verified`, message: `"verified" must be a boolean.` });
        continue;
      }
      if (!Array.isArray(entry.allowedRoles) || entry.allowedRoles.length === 0 || !entry.allowedRoles.every(isRole)) {
        issues.push({
          code: "REGISTRY_INVALID_PRESET",
          path: `${path}.allowedRoles`,
          message: `"allowedRoles" must be a non-empty list of valid roles.`,
        });
        continue;
      }
      if (entry.defaultEffort !== undefined && !isReasoningEffort(entry.defaultEffort)) {
        issues.push({
          code: "REGISTRY_INVALID_PRESET",
          path: `${path}.defaultEffort`,
          message: `Invalid defaultEffort "${describeValue(entry.defaultEffort)}".`,
        });
        continue;
      }
      models[key] = {
        key,
        label: entry.label.trim(),
        harness: entry.harness,
        modelId: entry.modelId,
        ...(entry.underlyingModel !== undefined ? { underlyingModel: entry.underlyingModel } : {}),
        verified: entry.verified,
        allowedRoles: [...entry.allowedRoles],
        ...(entry.defaultEffort !== undefined ? { defaultEffort: entry.defaultEffort } : {}),
      };
    }
  }

  const defaultRolePresets: Partial<Record<Role, string>> = {};
  if (!isRecord(raw.defaultRolePresets)) {
    issues.push({ code: "REGISTRY_INVALID_DEFAULTS", path: "defaultRolePresets", message: '"defaultRolePresets" must be an object.' });
  } else {
    for (const role of ROLES) {
      const presetKey = raw.defaultRolePresets[role];
      if (typeof presetKey !== "string" || !(presetKey in models)) {
        issues.push({
          code: "REGISTRY_INVALID_DEFAULTS",
          path: `defaultRolePresets.${role}`,
          message: `Default preset for role "${role}" must reference a defined model preset.`,
        });
      } else {
        defaultRolePresets[role] = presetKey;
      }
    }
  }

  const defaultPrWriterPresets: Partial<Record<HarnessId, string>> = {};
  if (raw.defaultPrWriterPresets !== undefined) {
    if (!isRecord(raw.defaultPrWriterPresets)) {
      issues.push({
        code: "REGISTRY_INVALID_DEFAULTS",
        path: "defaultPrWriterPresets",
        message: '"defaultPrWriterPresets" must be an object.',
      });
    } else {
      for (const [harnessId, presetKey] of Object.entries(raw.defaultPrWriterPresets)) {
        if (!isHarnessId(harnessId)) {
          issues.push({
            code: "REGISTRY_INVALID_DEFAULTS",
            path: `defaultPrWriterPresets.${harnessId}`,
            message: `Unknown harness "${harnessId}" in defaultPrWriterPresets.`,
          });
          continue;
        }
        if (typeof presetKey !== "string" || !(presetKey in models)) {
          issues.push({
            code: "REGISTRY_INVALID_DEFAULTS",
            path: `defaultPrWriterPresets.${harnessId}`,
            message: `Default pr-writer preset for harness "${harnessId}" must reference a defined model preset.`,
          });
          continue;
        }
        const model = models[presetKey];
        if (model !== undefined && !model.allowedRoles.includes("pr-writer")) {
          issues.push({
            code: "REGISTRY_INVALID_DEFAULTS",
            path: `defaultPrWriterPresets.${harnessId}`,
            message: `Default pr-writer preset "${presetKey}" for harness "${harnessId}" must allow the "pr-writer" role.`,
          });
          continue;
        }
        defaultPrWriterPresets[harnessId] = presetKey;
      }
    }
  }

  const defaultRoleLimits: Partial<Record<Role, ExecutionLimits>> = {};
  if (!isRecord(raw.defaultRoleLimits)) {
    issues.push({ code: "REGISTRY_INVALID_DEFAULTS", path: "defaultRoleLimits", message: '"defaultRoleLimits" must be an object.' });
  } else {
    for (const role of ROLES) {
      const limits = parseLimits(raw.defaultRoleLimits[role], `defaultRoleLimits.${role}`, issues);
      if (limits !== undefined) defaultRoleLimits[role] = limits;
    }
  }

  const defaultRoleEffort: Partial<Record<Role, ReasoningEffort>> = {};
  if (raw.defaultRoleEffort !== undefined) {
    if (!isRecord(raw.defaultRoleEffort)) {
      issues.push({ code: "REGISTRY_INVALID_DEFAULTS", path: "defaultRoleEffort", message: '"defaultRoleEffort" must be an object.' });
    } else {
      for (const [role, effort] of Object.entries(raw.defaultRoleEffort)) {
        if (!isRole(role) || !isReasoningEffort(effort)) {
          issues.push({
            code: "REGISTRY_INVALID_DEFAULTS",
            path: `defaultRoleEffort.${role}`,
            message: `Invalid default effort entry for "${role}".`,
          });
        } else {
          defaultRoleEffort[role] = effort;
        }
      }
    }
  }

  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    registry: {
      registryVersion: REGISTRY_VERSION,
      harnesses: harnesses as Record<HarnessId, HarnessDefinition>,
      models,
      defaultRolePresets: defaultRolePresets as Record<Role, string>,
      ...(Object.keys(defaultPrWriterPresets).length > 0 ? { defaultPrWriterPresets } : {}),
      defaultRoleLimits: defaultRoleLimits as Record<Role, ExecutionLimits>,
      defaultRoleEffort,
    },
  };
};

let cachedDefaultRegistry: HarnessRegistry | undefined;

/** Returns the validated built-in default harness and model registry. */
export const getDefaultRegistry = (): HarnessRegistry => {
  if (cachedDefaultRegistry !== undefined) return cachedDefaultRegistry;
  const parsed = parseRegistry(defaultRegistryJson);
  if (!parsed.ok) {
    throw new Error(`Built-in default registry is invalid: ${parsed.issues.map((issue) => issue.message).join("; ")}`);
  }
  cachedDefaultRegistry = parsed.registry;
  return cachedDefaultRegistry;
};

const withoutEgressHosts = (credentials: HarnessDefinition["credentials"]): HarnessDefinition["credentials"] =>
  Object.fromEntries(
    Object.entries(credentials).map(([mode, { containerEnvVar, hostEnvVar }]) => [mode, { containerEnvVar, hostEnvVar }]),
  );

/** Hosts a harness must reach to sign in and answer in one credential mode. */
export const egressHostsFor = (
  harness: HarnessDefinition,
  credentialMode: CredentialMode = harness.defaultCredentialMode,
): readonly string[] => harness.credentials[credentialMode]?.egressHosts ?? harness.defaultEgressHosts;

/** Applies project-level harness, model preset, and default role overrides without code changes. */
export const applyRegistryOverrides = (base: HarnessRegistry, overrides?: RegistryOverrides): RegistryParseResult => {
  if (overrides === undefined) return { ok: true, registry: base };
  const issues: RegistryIssue[] = [];

  const harnesses: Record<HarnessId, HarnessDefinition> = { ...base.harnesses };
  if (overrides.harnesses !== undefined) {
    for (const [rawId, patch] of Object.entries(overrides.harnesses) as [string, HarnessOverride | undefined][]) {
      if (!isHarnessId(rawId)) {
        issues.push({ code: "CONFIG_UNKNOWN_HARNESS", path: `registry.harnesses.${rawId}`, message: `Unknown harness "${rawId}".` });
        continue;
      }
      if (patch === undefined) continue;
      const existing = harnesses[rawId];
      const nextModes = patch.supportedCredentialModes ?? existing.supportedCredentialModes;
      if (nextModes.length === 0 || !nextModes.every((mode) => isCredentialMode(mode) && mode in existing.credentials)) {
        issues.push({
          code: "REGISTRY_INVALID_HARNESS",
          path: `registry.harnesses.${rawId}.supportedCredentialModes`,
          message: `Harness "${rawId}" supportedCredentialModes must be non-empty and map to defined credential slots.`,
        });
        continue;
      }
      const nextDefaultMode = patch.defaultCredentialMode ?? existing.defaultCredentialMode;
      if (!nextModes.includes(nextDefaultMode)) {
        issues.push({
          code: "REGISTRY_INVALID_HARNESS",
          path: `registry.harnesses.${rawId}.defaultCredentialMode`,
          message: `Harness "${rawId}" defaultCredentialMode "${nextDefaultMode}" is not in supportedCredentialModes.`,
        });
        continue;
      }
      const nextHosts = patch.defaultEgressHosts ?? existing.defaultEgressHosts;
      if (!nextHosts.every((host) => HOSTNAME_PATTERN.test(host))) {
        issues.push({
          code: "REGISTRY_INVALID_HARNESS",
          path: `registry.harnesses.${rawId}.defaultEgressHosts`,
          message: `Harness "${rawId}" defaultEgressHosts must contain valid hostnames.`,
        });
        continue;
      }
      harnesses[rawId] = {
        ...existing,
        ...(patch.label !== undefined ? { label: patch.label.trim() } : {}),
        ...(patch.liveSupported !== undefined ? { liveSupported: patch.liveSupported } : {}),
        supportedCredentialModes: [...nextModes],
        defaultCredentialMode: nextDefaultMode,
        ...(patch.effortSupport !== undefined ? { effortSupport: patch.effortSupport } : {}),
        // A project's own host list applies to every credential mode.
        ...(patch.defaultEgressHosts !== undefined ? { credentials: withoutEgressHosts(existing.credentials) } : {}),
        defaultEgressHosts: [...nextHosts],
      };
    }
  }

  const models: Record<string, ModelPreset> = { ...base.models };
  if (overrides.models !== undefined) {
    for (const [key, patch] of Object.entries(overrides.models)) {
      const path = `registry.models.${key}`;
      if (!PRESET_KEY_PATTERN.test(key)) {
        issues.push({ code: "REGISTRY_INVALID_PRESET", path, message: `Invalid model preset key "${key}".` });
        continue;
      }
      const existing = models[key];
      const harness = patch.harness ?? existing?.harness;
      const modelId = patch.modelId ?? existing?.modelId;
      if (harness === undefined || modelId === undefined) {
        issues.push({
          code: "REGISTRY_INVALID_PRESET",
          path,
          message: `New model preset "${key}" must specify both "harness" and "modelId".`,
        });
        continue;
      }
      if (!isHarnessId(harness)) {
        issues.push({ code: "CONFIG_UNKNOWN_HARNESS", path: `${path}.harness`, message: `Unknown harness "${describeValue(harness)}".` });
        continue;
      }
      if (!isValidModelId(modelId)) {
        issues.push({ code: "REGISTRY_INVALID_MODEL_ID", path: `${path}.modelId`, message: `Invalid model ID "${describeValue(modelId)}".` });
        continue;
      }
      const underlyingModel = patch.underlyingModel ?? existing?.underlyingModel;
      if (underlyingModel !== undefined && !isValidModelId(underlyingModel)) {
        issues.push({
          code: "REGISTRY_INVALID_MODEL_ID",
          path: `${path}.underlyingModel`,
          message: `Invalid underlyingModel "${describeValue(underlyingModel)}".`,
        });
        continue;
      }
      const allowedRoles = patch.allowedRoles ?? existing?.allowedRoles ?? ROLES;
      if (allowedRoles.length === 0 || !allowedRoles.every(isRole)) {
        issues.push({ code: "REGISTRY_INVALID_PRESET", path: `${path}.allowedRoles`, message: `Invalid allowedRoles for "${key}".` });
        continue;
      }
      const defaultEffort = patch.defaultEffort ?? existing?.defaultEffort;
      if (defaultEffort !== undefined && !isReasoningEffort(defaultEffort)) {
        issues.push({ code: "REGISTRY_INVALID_PRESET", path: `${path}.defaultEffort`, message: `Invalid defaultEffort for "${key}".` });
        continue;
      }
      models[key] = {
        key,
        label: (patch.label ?? existing?.label ?? key).trim(),
        harness,
        modelId,
        ...(underlyingModel !== undefined ? { underlyingModel } : {}),
        verified: patch.verified ?? existing?.verified ?? false,
        allowedRoles: [...allowedRoles],
        ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      };
    }
  }

  const defaultRolePresets: Record<Role, string> = { ...base.defaultRolePresets };
  if (overrides.defaultRolePresets !== undefined) {
    for (const [role, presetKey] of Object.entries(overrides.defaultRolePresets) as [string, string | undefined][]) {
      if (!isRole(role) || typeof presetKey !== "string" || !(presetKey in models)) {
        issues.push({
          code: "CONFIG_UNKNOWN_PRESET",
          path: `registry.defaultRolePresets.${role}`,
          message: `Default preset "${describeValue(presetKey)}" for role "${role}" does not exist in registry.models.`,
        });
        continue;
      }
      defaultRolePresets[role] = presetKey;
    }
  }

  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    registry: {
      ...base,
      harnesses,
      models,
      defaultRolePresets,
    },
  };
};

/**
 * The credential mode a container env holds for a harness: the first supported
 * mode whose container variable is set, else the harness default.
 */
export const credentialModeFromEnv = (
  registry: HarnessRegistry,
  harness: HarnessId,
  env: Readonly<Record<string, string>>,
): CredentialMode => {
  const definition = registry.harnesses[harness];
  for (const mode of definition.supportedCredentialModes) {
    const slot = definition.credentials[mode];
    if (slot !== undefined && (env[slot.containerEnvVar] ?? "").trim() !== "") return mode;
  }
  return definition.defaultCredentialMode;
};

/** Whether a model counts as verified, after the config's `verifiedCapabilities.models` overrides. */
export const lookupModelVerification = (
  harness: HarnessId,
  modelId: string,
  presetKey: string | undefined,
  defaultVerified: boolean,
  verifiedCapabilities?: VerifiedCapabilitiesConfig,
): boolean => {
  const entries = verifiedCapabilities?.models;
  if (entries === undefined) return defaultVerified;
  const scopedKey = `${harness}:${modelId}`;
  if (scopedKey in entries) return entries[scopedKey]?.verified ?? defaultVerified;
  if (modelId in entries) return entries[modelId]?.verified ?? defaultVerified;
  if (presetKey !== undefined && presetKey in entries) return entries[presetKey]?.verified ?? defaultVerified;
  return defaultVerified;
};

/**
 * Resolves per-role harness, model, credential mode, effort, limits, and
 * verification state, enforcing `requireDistinctReviewer` structurally.
 */
export const resolveRoleAssignments = (registry: HarnessRegistry, request: RoleResolutionRequest): RoleResolutionResult => {
  const issues: RegistryIssue[] = [];
  const activeRoles: Role[] = request.prCopyMode === "llm" ? [...REQUIRED_ROLES, "pr-writer"] : [...REQUIRED_ROLES];
  const resolved: Partial<Record<Role, ResolvedRoleAssignment>> = {};

  for (const role of activeRoles) {
    const input = request.roles[role];
    const path = `roles.${role}`;
    const hasExplicitModel = input?.model !== undefined;
    const hasExplicitHarness = input?.harness !== undefined;
    let presetKey: string | undefined = input?.preset;
    if (presetKey === undefined && !hasExplicitModel && !hasExplicitHarness) {
      if (role === "pr-writer") {
        const implementHarness = resolved.implement?.harness;
        const mappedPreset =
          implementHarness === undefined ? undefined : registry.defaultPrWriterPresets?.[implementHarness];
        const fallbackHarnessPreset =
          implementHarness === undefined
            ? undefined
            : Object.values(registry.models).find(
                (candidate) => candidate.harness === implementHarness && candidate.allowedRoles.includes("pr-writer"),
              )?.key;
        presetKey = mappedPreset ?? fallbackHarnessPreset ?? registry.defaultRolePresets["pr-writer"];
      } else {
        presetKey = registry.defaultRolePresets[role];
      }
    }

    let preset: ModelPreset | undefined;
    if (presetKey !== undefined) {
      preset = registry.models[presetKey];
      if (preset === undefined) {
        issues.push({
          code: "CONFIG_UNKNOWN_PRESET",
          path: `${path}.preset`,
          message: `Role "${role}" references unknown model preset "${presetKey}".`,
        });
        continue;
      }
      if (!preset.allowedRoles.includes(role)) {
        issues.push({
          code: "CONFIG_ROLE_MODEL_DISALLOWED",
          path: `${path}.preset`,
          message: `Preset "${presetKey}" is not allowed for role "${role}" (allowed: ${preset.allowedRoles.join(", ")}).`,
        });
        continue;
      }
    }

    const harness = input?.harness ?? preset?.harness;
    if (harness === undefined || !isHarnessId(harness)) {
      issues.push({
        code: "CONFIG_UNKNOWN_HARNESS",
        path: `${path}.harness`,
        message: `Role "${role}" must resolve to a supported harness (${HARNESS_IDS.join(", ")}).`,
      });
      continue;
    }

    const modelId = input?.model ?? preset?.modelId;
    if (modelId === undefined || !isValidModelId(modelId)) {
      issues.push({
        code: "CONFIG_INVALID_MODEL_ID",
        path: `${path}.model`,
        message: `Role "${role}" requires a valid model ID.`,
      });
      continue;
    }

    const harnessDef = registry.harnesses[harness];
    const harnessPolicy = request.verifiedCapabilities?.harnesses?.[harness];
    if (harnessPolicy?.enabled === false) {
      issues.push({
        code: "CONFIG_HARNESS_DISABLED",
        path: `${path}.harness`,
        message: `Harness "${harness}" is disabled in verifiedCapabilities.harnesses.`,
      });
      continue;
    }

    const allowedModes = harnessPolicy?.allowedCredentialModes ?? harnessDef.supportedCredentialModes;
    const inheritedCredentialMode =
      role === "pr-writer" &&
      input?.credentialMode === undefined &&
      resolved.implement !== undefined &&
      resolved.implement.harness === harness
        ? resolved.implement.credentialMode
        : undefined;
    const credentialMode = input?.credentialMode ?? inheritedCredentialMode ?? harnessDef.defaultCredentialMode;
    if (!harnessDef.supportedCredentialModes.includes(credentialMode) || !allowedModes.includes(credentialMode)) {
      issues.push({
        code: "CONFIG_CREDENTIAL_MODE_UNSUPPORTED",
        path: `${path}.credentialMode`,
        message: `Harness "${harness}" does not permit credentialMode "${credentialMode}".`,
      });
      continue;
    }

    const baseLimits = registry.defaultRoleLimits[role];
    const limits: ExecutionLimits = {
      timeoutMs: input?.limits?.timeoutMs ?? baseLimits.timeoutMs,
      maxTurns: input?.limits?.maxTurns ?? baseLimits.maxTurns,
      maxBudgetUsd: input?.limits?.maxBudgetUsd ?? baseLimits.maxBudgetUsd,
    };
    if (!isValidLimits(limits)) {
      issues.push({
        code: "CONFIG_INVALID_LIMITS",
        path: `${path}.limits`,
        message: `Role "${role}" limits require positive timeoutMs, positive integer maxTurns, and positive maxBudgetUsd.`,
      });
      continue;
    }

    const effort = input?.effort ?? preset?.defaultEffort ?? registry.defaultRoleEffort[role];
    const matchedPreset =
      preset !== undefined && preset.harness === harness && preset.modelId === modelId
        ? preset
        : Object.values(registry.models).find((entry) => entry.harness === harness && entry.modelId === modelId);
    const defaultVerified = matchedPreset?.verified ?? false;
    const verified = lookupModelVerification(harness, modelId, presetKey ?? matchedPreset?.key, defaultVerified, request.verifiedCapabilities);

    if (request.verifiedCapabilities?.requireVerifiedModels === true && !verified) {
      issues.push({
        code: "CONFIG_UNVERIFIED_MODEL",
        path: `${path}.model`,
        message: `Model "${modelId}" on harness "${harness}" is not verified. Verify it via live preflight and mark it verified in config, or set verifiedCapabilities.requireVerifiedModels to false.`,
      });
    }

    const underlyingModel = canonicalUnderlyingModel(modelId, input?.underlyingModel ?? preset?.underlyingModel);
    resolved[role] = {
      role,
      ...(presetKey !== undefined ? { preset: presetKey } : {}),
      harness,
      modelId,
      underlyingModel,
      verified,
      ...(effort !== undefined ? { effort } : {}),
      effortSupport: effort === undefined ? "not-requested" : harnessDef.effortSupport,
      credentialMode,
      limits,
    };
  }

  if (request.requireDistinctReviewer && resolved.review !== undefined) {
    const reviewer = resolved.review;
    for (const authorRole of ["implement", "fix"] as const) {
      const author = resolved[authorRole];
      if (author !== undefined && sameUnderlyingModel(author.underlyingModel, reviewer.underlyingModel)) {
        issues.push({
          code: "CONFIG_REVIEWER_NOT_DISTINCT",
          path: "roles.review",
          message: `Independent reviewer model "${reviewer.modelId}" resolves to the same underlying model ("${reviewer.underlyingModel}") as "${authorRole}" ("${author.modelId}"). Choose a distinct underlying model or set requireDistinctReviewer to false.`,
        });
      }
    }
  }

  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    assignments: {
      implement: resolved.implement as ResolvedRoleAssignment,
      review: resolved.review as ResolvedRoleAssignment,
      fix: resolved.fix as ResolvedRoleAssignment,
      ...(resolved["pr-writer"] !== undefined ? { "pr-writer": resolved["pr-writer"] } : {}),
    },
  };
};
