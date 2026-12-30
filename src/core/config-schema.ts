/**
 * Public configuration schema, defaults, and pure validation for `sandcastle-runner`.
 *
 * Configuration lives at the repository root (`sandcastle-runner.config.json` or
 * `.sandcastle-runner.json`), explicitly outside `.factory/` or any enterprise
 * governance declaration directory.
 */
import { allProviderCredentialNames } from "./credential-guard.ts";
import { isGitHubCredentialName } from "./env-guard.ts";
import {
  applyRegistryOverrides,
  CREDENTIAL_MODES,
  EFFORT_SUPPORT_LEVELS,
  getDefaultRegistry,
  HARNESS_IDS,
  isCredentialMode,
  isHarnessId,
  isReasoningEffort,
  isRole,
  isValidModelId,
  PR_COPY_MODES,
  REASONING_EFFORTS,
  resolveRoleAssignments,
  ROLES,
  type CredentialMode,
  type EffortSupportLevel,
  type ExecutionLimits,
  type HarnessCapabilityPolicy,
  type HarnessId,
  type HarnessOverride,
  type HarnessRegistry,
  type ModelPresetOverride,
  type ModelVerificationEntry,
  type PrCopyMode,
  type RegistryIssueCode,
  type RegistryOverrides,
  type ResolvedRoleAssignments,
  type Role,
  type RoleInputConfig,
} from "./harness-registry.ts";
import { describeValue, isNonNegativeInteger, isPositiveInteger, isPositiveNumber, isRecord } from "./primitives.ts";
import { HOST_ONLY_SECRET_KEYS, PROVIDER_SECRET_KEYS } from "./secret-names.ts";

export const CONFIG_SCHEMA_VERSION = 1 as const;

export const CONFIG_FILENAMES = ["sandcastle-runner.config.json", ".sandcastle-runner.json"] as const;

export const FORBIDDEN_CONFIG_DIRECTORIES = [".factory"] as const;

export const CONTAINER_RUNTIMES = ["docker", "podman"] as const;
export type ContainerRuntime = (typeof CONTAINER_RUNTIMES)[number];

export const EGRESS_PROFILES = ["provider-only", "unrestricted", "none", "custom"] as const;
export type EgressProfile = (typeof EGRESS_PROFILES)[number];

export const TRACKER_TYPES = ["github-issues", "linear", "local-markdown"] as const;
export type TrackerType = (typeof TRACKER_TYPES)[number];

export const TICKET_FILTERS = ["leaf", "child-only"] as const;
export type TicketFilter = (typeof TICKET_FILTERS)[number];

export const STACK_MODES = ["none", "branch", "github-native"] as const;
export type StackMode = (typeof STACK_MODES)[number];

export interface ContainerResources {
  readonly memory: string;
  readonly cpus: number;
  readonly pidsLimit: number;
}

export interface ContainerMount {
  readonly source: string;
  readonly target: string;
  readonly readOnly: boolean;
}

export interface ContainerEgressConfig {
  readonly profile: EgressProfile;
  readonly allowedHosts: readonly string[];
}

export interface ContainerConfig {
  readonly runtime: ContainerRuntime;
  readonly image?: string;
  readonly resources: ContainerResources;
  readonly mounts: readonly ContainerMount[];
  readonly egress: ContainerEgressConfig;
}

export interface RoleContainerOverride {
  readonly resources?: ContainerResources;
  readonly mounts?: readonly ContainerMount[];
  readonly egress?: ContainerEgressConfig;
}

export interface ChecksConfig {
  readonly command?: string;
  readonly timeoutMs: number;
}

export interface TrackerConfig {
  readonly type: TrackerType;
  readonly ticketFilter: TicketFilter;
  readonly teamKey?: string;
  readonly directory?: string;
  readonly labelPrefix?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly lightweightStack?: boolean;
}

export type NotifierTarget =
  | { readonly type: "github-summary" }
  | {
      readonly type: "webhook";
      /** Literal `https://` URL. Use `urlEnv` instead when the URL itself is a secret. */
      readonly url?: string;
      /** Name of the host environment variable holding the URL. */
      readonly urlEnv?: string;
      /** Literal, non-secret headers. */
      readonly headers?: Readonly<Record<string, string>>;
      /** Header name to the host environment variable holding its value. */
      readonly headerEnv?: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "local";
      /** Alert file, relative to the repository root. */
      readonly file?: string;
      /** Optional shell command run once per alert. */
      readonly command?: string;
    };

export interface NotifierConfig {
  readonly targets: readonly NotifierTarget[];
}

export interface StackConfig {
  readonly mode: StackMode;
  readonly maxStacks: number;
  readonly maxPullsPerStack: number;
  readonly autoDrain: boolean;
  /** Fix cycles allowed per formal change request in `github-native` mode (default 2). */
  readonly maxChangeRequestFixCycles?: number;
  /** Engine runs allowed in one `autoDrain` pass (default 10). */
  readonly maxTicketsPerDrain?: number;
}

export interface BookendConfig {
  readonly enabled: boolean;
  readonly beginCommand?: string;
  readonly endCommand?: string;
  /** Host environment variables the ledger commands may read, for example the ledger's own token. */
  readonly env?: readonly string[];
}

export interface ResolvedVerifiedCapabilities {
  readonly requireVerifiedModels: boolean;
  readonly harnesses: Readonly<Partial<Record<HarnessId, HarnessCapabilityPolicy>>>;
  readonly models: Readonly<Record<string, ModelVerificationEntry>>;
}

export interface ResolvedRunnerConfig {
  readonly schemaVersion: typeof CONFIG_SCHEMA_VERSION;
  readonly requireDistinctReviewer: boolean;
  /**
   * Explicit opt-out from Main Branch protection enforcement (default `false`).
   * In CI (`Plan & Claim` and live `preflight`), BOTH this setting AND workflow/CLI
   * flag `allow-unprotected-default-branch: true` must be enabled; `allow_auto_merge`
   * remains forbidden whenever readable.
   */
  readonly allowUnprotectedDefaultBranch: boolean;
  /** Fix-and-re-review cycles before a ticket is blocked. Provider-separated workflow runs stop at `PROVIDER_SEPARATED_MAX_FIX_CYCLES`. */
  readonly maxFixCycles: number;
  readonly maxReviewParseRetries: number;
  readonly prCopyMode: PrCopyMode;
  readonly registry: HarnessRegistry;
  readonly roles: ResolvedRoleAssignments;
  readonly roleContainers: Readonly<Partial<Record<Role, RoleContainerOverride>>>;
  readonly container: ContainerConfig;
  readonly verifiedCapabilities: ResolvedVerifiedCapabilities;
  readonly checks: ChecksConfig;
  readonly tracker: TrackerConfig;
  readonly notifier: NotifierConfig;
  readonly stack: StackConfig;
  readonly bookend: BookendConfig;
}

export type ConfigErrorCode =
  | RegistryIssueCode
  | "CONFIG_INVALID_ROOT"
  | "CONFIG_UNSUPPORTED_SCHEMA_VERSION"
  | "CONFIG_UNKNOWN_KEY"
  | "CONFIG_INVALID_TYPE"
  | "CONFIG_INVALID_VALUE"
  | "CONFIG_INVALID_ENUM"
  | "CONFIG_INVALID_MEMORY_LIMIT"
  | "CONFIG_INVALID_MOUNT"
  | "CONFIG_MOUNT_TARGET_CONFLICT"
  | "CONFIG_FORBIDDEN_MOUNT"
  | "CONFIG_EGRESS_CONFLICT"
  | "CONFIG_BOOKEND_CONFLICT"
  | "CONFIG_FORBIDDEN_PATH"
  | "CONFIG_AMBIGUOUS_FILES"
  | "CONFIG_PARSE_ERROR"
  | "CONFIG_NOT_FOUND";

export interface ConfigIssue {
  readonly code: ConfigErrorCode;
  readonly path: string;
  readonly message: string;
}

export type ConfigValidationResult =
  | { readonly ok: true; readonly config: ResolvedRunnerConfig }
  | { readonly ok: false; readonly issues: readonly ConfigIssue[] };

export type ConfigPathValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly issue: ConfigIssue };

/** Engineering-grade container defaults (4 GB RAM, 4 CPUs, 512 PIDs). */
export const DEFAULT_CONTAINER_RESOURCES: ContainerResources = {
  memory: "4g",
  cpus: 4,
  pidsLimit: 512,
};

/**
 * Caps `resources.cpus` so it never exceeds the host's `availableCpus`,
 * preventing container runtimes from rejecting `--cpus` values larger than
 * the host CPU count. Returns `resources` unchanged when `availableCpus` is
 * not a positive finite number or `resources.cpus <= availableCpus`.
 */
export const clampContainerResources = (
  resources: ContainerResources,
  availableCpus: number,
): ContainerResources => {
  if (!Number.isFinite(availableCpus) || availableCpus <= 0 || resources.cpus <= availableCpus) {
    return resources;
  }
  return { ...resources, cpus: availableCpus };
};

export const DEFAULT_CHECKS_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_FIX_CYCLES = 3;
export const DEFAULT_MAX_REVIEW_PARSE_RETRIES = 2;

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "$schema",
  "$comment",
  "schemaVersion",
  "requireDistinctReviewer",
  "allowUnprotectedDefaultBranch",
  "maxFixCycles",
  "maxReviewParseRetries",
  "prCopyMode",
  "roles",
  "container",
  "verifiedCapabilities",
  "registry",
  "checks",
  "tracker",
  "notifier",
  "stack",
  "bookend",
]);

const MEMORY_PATTERN = /^(\d+)([kmgKMG])$/;
const MIN_MEMORY_BYTES = 256 * 1024 * 1024;
const HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

const FORBIDDEN_MOUNT_PATTERNS = [
  /(^|\/)docker\.sock$/i,
  /(^|\/)podman\.sock$/i,
  /(^|\/)containerd\.sock$/i,
  /^\/etc\/shadow$/i,
  /^\/etc\/passwd$/i,
  /^\/proc(\/|$)/i,
  /^\/sys(\/|$)/i,
];

const parseMemoryBytes = (value: string): number | undefined => {
  const match = MEMORY_PATTERN.exec(value);
  if (match === null) return undefined;
  const amount = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  if (unit === "k") return amount * 1024;
  if (unit === "m") return amount * 1024 * 1024;
  if (unit === "g") return amount * 1024 * 1024 * 1024;
  return undefined;
};

const normalizeSlashes = (input: string): string => input.replace(/\\/g, "/");

const isAbsolutePathString = (normalized: string): boolean =>
  normalized.startsWith("/") || /^[A-Za-z]:\//i.test(normalized);

/**
 * Returns true when `value` is a strictly contained relative path (no absolute
 * prefix, no Windows drive prefix, no null bytes, no `.` or `..` segments).
 */
export const isSafeRelativePath = (value: string): boolean => {
  const normalized = normalizeSlashes(value).trim();
  if (normalized === "" || normalized.includes("\0") || isAbsolutePathString(normalized)) {
    return false;
  }
  const segments = normalized.split("/");
  return !segments.includes("..") && !segments.includes(".") && segments.every((segment) => segment.length > 0);
};

/**
 * Ensures a configuration path stays contained within `rootDir` (no traversal
 * or external absolute paths) and does not live inside `.factory/` or any
 * forbidden governance declaration directory.
 */
export const validateConfigPath = (configPath: string, rootDir?: string): ConfigPathValidationResult => {
  const normalizedPath = normalizeSlashes(configPath).trim();
  if (normalizedPath === "" || normalizedPath.includes("\0")) {
    return {
      ok: false,
      issue: {
        code: "CONFIG_FORBIDDEN_PATH",
        path: "configPath",
        message: `Configuration path "${configPath}" must be a valid relative path inside the repository.`,
      },
    };
  }
  const normalizedRoot = rootDir !== undefined ? normalizeSlashes(rootDir).replace(/\/+$/, "") : undefined;
  let relative: string;
  if (isAbsolutePathString(normalizedPath)) {
    if (normalizedRoot === undefined || !normalizedPath.startsWith(`${normalizedRoot}/`)) {
      return {
        ok: false,
        issue: {
          code: "CONFIG_FORBIDDEN_PATH",
          path: "configPath",
          message: `Configuration path "${configPath}" must stay inside the repository root (external absolute paths are forbidden).`,
        },
      };
    }
    relative = normalizedPath.slice(normalizedRoot.length + 1);
  } else {
    relative = normalizedPath;
  }
  const segments = relative.split("/").filter((segment) => segment.length > 0);
  if (segments.includes("..")) {
    return {
      ok: false,
      issue: {
        code: "CONFIG_FORBIDDEN_PATH",
        path: "configPath",
        message: `Configuration path "${configPath}" must not traverse outside the repository root using "..".`,
      },
    };
  }
  for (const forbidden of FORBIDDEN_CONFIG_DIRECTORIES) {
    if (segments.includes(forbidden)) {
      return {
        ok: false,
        issue: {
          code: "CONFIG_FORBIDDEN_PATH",
          path: "configPath",
          message: `Configuration path "${configPath}" must not live inside "${forbidden}/". Place config at the repository root (${CONFIG_FILENAMES.join(" or ")}).`,
        },
      };
    }
  }
  return { ok: true };
};

const parseResources = (
  raw: unknown,
  path: string,
  base: ContainerResources,
  issues: ConfigIssue[],
): ContainerResources => {
  if (raw === undefined) return base;
  if (!isRecord(raw)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path, message: "Container resources must be an object." });
    return base;
  }

  let memory = base.memory;
  if (raw.memory !== undefined) {
    if (typeof raw.memory !== "string") {
      issues.push({ code: "CONFIG_INVALID_MEMORY_LIMIT", path: `${path}.memory`, message: "Memory limit must be a string such as \"4g\" or \"2048m\"." });
    } else {
      const bytes = parseMemoryBytes(raw.memory);
      if (bytes === undefined || bytes < MIN_MEMORY_BYTES) {
        issues.push({
          code: "CONFIG_INVALID_MEMORY_LIMIT",
          path: `${path}.memory`,
          message: `Memory limit "${raw.memory}" must match <digits><k|m|g> and be at least 256m.`,
        });
      } else {
        memory = raw.memory.toLowerCase();
      }
    }
  }

  let cpus = base.cpus;
  if (raw.cpus !== undefined) {
    if (!isPositiveNumber(raw.cpus) || raw.cpus > 128) {
      issues.push({
        code: "CONFIG_INVALID_VALUE",
        path: `${path}.cpus`,
        message: "Container cpus must be a positive number up to 128.",
      });
    } else {
      cpus = raw.cpus;
    }
  }

  let pidsLimit = base.pidsLimit;
  if (raw.pidsLimit !== undefined) {
    if (!isPositiveInteger(raw.pidsLimit) || raw.pidsLimit < 64 || raw.pidsLimit > 65_536) {
      issues.push({
        code: "CONFIG_INVALID_VALUE",
        path: `${path}.pidsLimit`,
        message: "Container pidsLimit must be an integer between 64 and 65536.",
      });
    } else {
      pidsLimit = raw.pidsLimit;
    }
  }

  return { memory, cpus, pidsLimit };
};

const isForbiddenMountPath = (value: string): boolean => {
  const normalized = normalizeSlashes(value.trim());
  return FORBIDDEN_MOUNT_PATTERNS.some((pattern) => pattern.test(normalized));
};

const parseMounts = (raw: unknown, path: string, issues: ConfigIssue[]): readonly ContainerMount[] => {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path, message: "Container mounts must be an array." });
    return [];
  }
  const mounts: ContainerMount[] = [];
  const seenTargets = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const entry: unknown = raw[index];
    const entryPath = `${path}[${index}]`;
    if (!isRecord(entry)) {
      issues.push({ code: "CONFIG_INVALID_MOUNT", path: entryPath, message: "Each mount must be an object." });
      continue;
    }
    const source = typeof entry.source === "string" ? entry.source.trim() : "";
    const target = typeof entry.target === "string" ? entry.target.trim() : "";
    const readOnly = entry.readOnly ?? true;
    if (source === "" || target === "") {
      issues.push({ code: "CONFIG_INVALID_MOUNT", path: entryPath, message: "Mount requires non-empty source and target paths." });
      continue;
    }
    if (!target.startsWith("/") || target.split("/").includes("..")) {
      issues.push({
        code: "CONFIG_INVALID_MOUNT",
        path: `${entryPath}.target`,
        message: `Mount target "${target}" must be an absolute container path without ".." segments.`,
      });
      continue;
    }
    if (typeof readOnly !== "boolean") {
      issues.push({ code: "CONFIG_INVALID_TYPE", path: `${entryPath}.readOnly`, message: "Mount readOnly must be a boolean." });
      continue;
    }
    if (isForbiddenMountPath(source) || isForbiddenMountPath(target)) {
      issues.push({
        code: "CONFIG_FORBIDDEN_MOUNT",
        path: entryPath,
        message: `Mount "${source}" -> "${target}" targets a forbidden host socket or system path.`,
      });
      continue;
    }
    if (seenTargets.has(target)) {
      issues.push({
        code: "CONFIG_MOUNT_TARGET_CONFLICT",
        path: `${entryPath}.target`,
        message: `Duplicate container mount target "${target}".`,
      });
      continue;
    }
    seenTargets.add(target);
    mounts.push({ source, target, readOnly });
  }
  return mounts;
};

const parseEgress = (
  raw: unknown,
  path: string,
  base: ContainerEgressConfig,
  issues: ConfigIssue[],
): ContainerEgressConfig => {
  if (raw === undefined) return base;
  if (!isRecord(raw)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path, message: "Container egress must be an object." });
    return base;
  }

  let profile: EgressProfile = base.profile;
  if (raw.profile !== undefined) {
    if (typeof raw.profile !== "string" || !(EGRESS_PROFILES as readonly string[]).includes(raw.profile)) {
      issues.push({
        code: "CONFIG_INVALID_ENUM",
        path: `${path}.profile`,
        message: `Egress profile must be one of: ${EGRESS_PROFILES.join(", ")}.`,
      });
    } else {
      profile = raw.profile as EgressProfile;
    }
  }

  let allowedHosts: string[] = [...base.allowedHosts];
  if (raw.allowedHosts !== undefined) {
    if (!Array.isArray(raw.allowedHosts)) {
      issues.push({ code: "CONFIG_INVALID_TYPE", path: `${path}.allowedHosts`, message: "allowedHosts must be an array of hostnames." });
    } else {
      allowedHosts = [];
      for (let index = 0; index < raw.allowedHosts.length; index += 1) {
        const host: unknown = raw.allowedHosts[index];
        if (typeof host !== "string" || !HOSTNAME_PATTERN.test(host)) {
          issues.push({
            code: "CONFIG_INVALID_VALUE",
            path: `${path}.allowedHosts[${index}]`,
            message: `Invalid egress hostname "${String(host)}". Provide bare hostnames without scheme or wildcards.`,
          });
        } else {
          allowedHosts.push(host.toLowerCase());
        }
      }
    }
  }

  if (profile === "custom" && allowedHosts.length === 0) {
    issues.push({
      code: "CONFIG_EGRESS_CONFLICT",
      path,
      message: 'Egress profile "custom" requires a non-empty allowedHosts list.',
    });
  }
  if ((profile === "none" || profile === "unrestricted") && allowedHosts.length > 0) {
    issues.push({
      code: "CONFIG_EGRESS_CONFLICT",
      path,
      message: `Egress profile "${profile}" conflicts with non-empty allowedHosts.`,
    });
  }

  return { profile, allowedHosts };
};

const parseContainerConfig = (raw: unknown, issues: ConfigIssue[]): ContainerConfig => {
  const defaultEgress: ContainerEgressConfig = { profile: "provider-only", allowedHosts: [] };
  if (raw === undefined) {
    return {
      runtime: "docker",
      resources: DEFAULT_CONTAINER_RESOURCES,
      mounts: [],
      egress: defaultEgress,
    };
  }
  if (!isRecord(raw)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path: "container", message: '"container" must be an object.' });
    return {
      runtime: "docker",
      resources: DEFAULT_CONTAINER_RESOURCES,
      mounts: [],
      egress: defaultEgress,
    };
  }

  let runtime: ContainerRuntime = "docker";
  if (raw.runtime !== undefined) {
    if (typeof raw.runtime !== "string" || !(CONTAINER_RUNTIMES as readonly string[]).includes(raw.runtime)) {
      issues.push({
        code: "CONFIG_INVALID_ENUM",
        path: "container.runtime",
        message: `Container runtime must be one of: ${CONTAINER_RUNTIMES.join(", ")}.`,
      });
    } else {
      runtime = raw.runtime as ContainerRuntime;
    }
  }

  let image: string | undefined;
  if (raw.image !== undefined) {
    if (typeof raw.image !== "string" || raw.image.trim() === "" || /\s/.test(raw.image)) {
      issues.push({
        code: "CONFIG_INVALID_VALUE",
        path: "container.image",
        message: "Container image must be a non-empty image reference without whitespace.",
      });
    } else {
      image = raw.image.trim();
    }
  }

  const resources = parseResources(raw.resources, "container.resources", DEFAULT_CONTAINER_RESOURCES, issues);
  const mounts = parseMounts(raw.mounts, "container.mounts", issues);
  const egress = parseEgress(raw.egress, "container.egress", defaultEgress, issues);

  return {
    runtime,
    ...(image !== undefined ? { image } : {}),
    resources,
    mounts,
    egress,
  };
};

const parseRegistryOverrides = (raw: unknown, issues: ConfigIssue[]): RegistryOverrides | undefined => {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path: "registry", message: '"registry" must be an object.' });
    return undefined;
  }

  let harnesses: Partial<Record<HarnessId, HarnessOverride>> | undefined;
  if (raw.harnesses !== undefined) {
    if (!isRecord(raw.harnesses)) {
      issues.push({ code: "CONFIG_INVALID_TYPE", path: "registry.harnesses", message: '"registry.harnesses" must be an object.' });
    } else {
      harnesses = {};
      for (const [key, entry] of Object.entries(raw.harnesses)) {
        const path = `registry.harnesses.${key}`;
        if (!isHarnessId(key)) {
          issues.push({ code: "CONFIG_UNKNOWN_HARNESS", path, message: `Unknown harness "${key}".` });
          continue;
        }
        if (!isRecord(entry)) {
          issues.push({ code: "CONFIG_INVALID_TYPE", path, message: `Harness override "${key}" must be an object.` });
          continue;
        }
        const patch: {
          label?: string;
          liveSupported?: boolean;
          supportedCredentialModes?: readonly CredentialMode[];
          defaultCredentialMode?: CredentialMode;
          effortSupport?: EffortSupportLevel;
          defaultEgressHosts?: readonly string[];
        } = {};
        if (entry.label !== undefined) {
          if (typeof entry.label !== "string" || entry.label.trim() === "") {
            issues.push({ code: "CONFIG_INVALID_VALUE", path: `${path}.label`, message: "Harness label must be a non-empty string." });
          } else {
            patch.label = entry.label;
          }
        }
        if (entry.liveSupported !== undefined) {
          if (typeof entry.liveSupported !== "boolean") {
            issues.push({ code: "CONFIG_INVALID_TYPE", path: `${path}.liveSupported`, message: "liveSupported must be a boolean." });
          } else {
            patch.liveSupported = entry.liveSupported;
          }
        }
        if (entry.supportedCredentialModes !== undefined) {
          if (!Array.isArray(entry.supportedCredentialModes) || !entry.supportedCredentialModes.every(isCredentialMode)) {
            issues.push({
              code: "CONFIG_INVALID_ENUM",
              path: `${path}.supportedCredentialModes`,
              message: `supportedCredentialModes must contain only: ${CREDENTIAL_MODES.join(", ")}.`,
            });
          } else {
            patch.supportedCredentialModes = entry.supportedCredentialModes;
          }
        }
        if (entry.defaultCredentialMode !== undefined) {
          if (!isCredentialMode(entry.defaultCredentialMode)) {
            issues.push({
              code: "CONFIG_INVALID_ENUM",
              path: `${path}.defaultCredentialMode`,
              message: `defaultCredentialMode must be one of: ${CREDENTIAL_MODES.join(", ")}.`,
            });
          } else {
            patch.defaultCredentialMode = entry.defaultCredentialMode;
          }
        }
        if (entry.effortSupport !== undefined) {
          if (typeof entry.effortSupport !== "string" || !(EFFORT_SUPPORT_LEVELS as readonly string[]).includes(entry.effortSupport)) {
            issues.push({
              code: "CONFIG_INVALID_ENUM",
              path: `${path}.effortSupport`,
              message: `effortSupport must be one of: ${EFFORT_SUPPORT_LEVELS.join(", ")}.`,
            });
          } else {
            patch.effortSupport = entry.effortSupport as EffortSupportLevel;
          }
        }
        if (entry.defaultEgressHosts !== undefined) {
          if (!Array.isArray(entry.defaultEgressHosts) || !entry.defaultEgressHosts.every((h): h is string => typeof h === "string")) {
            issues.push({ code: "CONFIG_INVALID_TYPE", path: `${path}.defaultEgressHosts`, message: "defaultEgressHosts must be an array of strings." });
          } else {
            patch.defaultEgressHosts = entry.defaultEgressHosts;
          }
        }
        harnesses[key] = patch;
      }
    }
  }

  let models: Record<string, ModelPresetOverride> | undefined;
  if (raw.models !== undefined) {
    if (!isRecord(raw.models)) {
      issues.push({ code: "CONFIG_INVALID_TYPE", path: "registry.models", message: '"registry.models" must be an object.' });
    } else {
      models = {};
      for (const [key, entry] of Object.entries(raw.models)) {
        const path = `registry.models.${key}`;
        if (!isRecord(entry)) {
          issues.push({ code: "CONFIG_INVALID_TYPE", path, message: `Model preset override "${key}" must be an object.` });
          continue;
        }
        const patch: {
          label?: string;
          harness?: HarnessId;
          modelId?: string;
          underlyingModel?: string;
          verified?: boolean;
          allowedRoles?: readonly Role[];
          defaultEffort?: (typeof REASONING_EFFORTS)[number];
        } = {};
        if (entry.label !== undefined) {
          if (typeof entry.label !== "string" || entry.label.trim() === "") {
            issues.push({ code: "CONFIG_INVALID_VALUE", path: `${path}.label`, message: "Model label must be a non-empty string." });
          } else {
            patch.label = entry.label;
          }
        }
        if (entry.harness !== undefined) {
          if (!isHarnessId(entry.harness)) {
            issues.push({ code: "CONFIG_UNKNOWN_HARNESS", path: `${path}.harness`, message: `Unknown harness "${describeValue(entry.harness)}".` });
          } else {
            patch.harness = entry.harness;
          }
        }
        if (entry.modelId !== undefined) {
          if (!isValidModelId(entry.modelId)) {
            issues.push({ code: "CONFIG_INVALID_MODEL_ID", path: `${path}.modelId`, message: `Invalid model ID "${describeValue(entry.modelId)}".` });
          } else {
            patch.modelId = entry.modelId;
          }
        }
        if (entry.underlyingModel !== undefined) {
          if (!isValidModelId(entry.underlyingModel)) {
            issues.push({
              code: "CONFIG_INVALID_MODEL_ID",
              path: `${path}.underlyingModel`,
              message: `Invalid underlyingModel "${describeValue(entry.underlyingModel)}".`,
            });
          } else {
            patch.underlyingModel = entry.underlyingModel;
          }
        }
        if (entry.verified !== undefined) {
          if (typeof entry.verified !== "boolean") {
            issues.push({ code: "CONFIG_INVALID_TYPE", path: `${path}.verified`, message: "verified must be a boolean." });
          } else {
            patch.verified = entry.verified;
          }
        }
        if (entry.allowedRoles !== undefined) {
          if (!Array.isArray(entry.allowedRoles) || !entry.allowedRoles.every(isRole)) {
            issues.push({
              code: "CONFIG_INVALID_ENUM",
              path: `${path}.allowedRoles`,
              message: `allowedRoles must contain only: ${ROLES.join(", ")}.`,
            });
          } else {
            patch.allowedRoles = entry.allowedRoles;
          }
        }
        if (entry.defaultEffort !== undefined) {
          if (!isReasoningEffort(entry.defaultEffort)) {
            issues.push({
              code: "CONFIG_INVALID_ENUM",
              path: `${path}.defaultEffort`,
              message: `defaultEffort must be one of: ${REASONING_EFFORTS.join(", ")}.`,
            });
          } else {
            patch.defaultEffort = entry.defaultEffort;
          }
        }
        models[key] = patch;
      }
    }
  }

  let defaultRolePresets: Partial<Record<Role, string>> | undefined;
  if (raw.defaultRolePresets !== undefined) {
    if (!isRecord(raw.defaultRolePresets)) {
      issues.push({ code: "CONFIG_INVALID_TYPE", path: "registry.defaultRolePresets", message: '"registry.defaultRolePresets" must be an object.' });
    } else {
      defaultRolePresets = {};
      for (const [role, presetKey] of Object.entries(raw.defaultRolePresets)) {
        if (!isRole(role)) {
          issues.push({ code: "CONFIG_UNKNOWN_KEY", path: `registry.defaultRolePresets.${role}`, message: `Unknown role "${role}".` });
          continue;
        }
        if (typeof presetKey !== "string" || presetKey.trim() === "") {
          issues.push({ code: "CONFIG_INVALID_VALUE", path: `registry.defaultRolePresets.${role}`, message: "Preset name must be a non-empty string." });
          continue;
        }
        defaultRolePresets[role] = presetKey.trim();
      }
    }
  }

  return {
    ...(harnesses !== undefined ? { harnesses } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(defaultRolePresets !== undefined ? { defaultRolePresets } : {}),
  };
};

const parseVerifiedCapabilities = (raw: unknown, issues: ConfigIssue[]): ResolvedVerifiedCapabilities => {
  if (raw === undefined) {
    return { requireVerifiedModels: true, harnesses: {}, models: {} };
  }
  if (!isRecord(raw)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path: "verifiedCapabilities", message: '"verifiedCapabilities" must be an object.' });
    return { requireVerifiedModels: true, harnesses: {}, models: {} };
  }

  let requireVerifiedModels = true;
  if (raw.requireVerifiedModels !== undefined) {
    if (typeof raw.requireVerifiedModels !== "boolean") {
      issues.push({
        code: "CONFIG_INVALID_TYPE",
        path: "verifiedCapabilities.requireVerifiedModels",
        message: "requireVerifiedModels must be a boolean.",
      });
    } else {
      requireVerifiedModels = raw.requireVerifiedModels;
    }
  }

  const harnesses: Partial<Record<HarnessId, HarnessCapabilityPolicy>> = {};
  if (raw.harnesses !== undefined) {
    if (!isRecord(raw.harnesses)) {
      issues.push({ code: "CONFIG_INVALID_TYPE", path: "verifiedCapabilities.harnesses", message: "harnesses must be an object." });
    } else {
      for (const [key, entry] of Object.entries(raw.harnesses)) {
        const path = `verifiedCapabilities.harnesses.${key}`;
        if (!isHarnessId(key)) {
          issues.push({ code: "CONFIG_UNKNOWN_HARNESS", path, message: `Unknown harness "${key}".` });
          continue;
        }
        if (!isRecord(entry)) {
          issues.push({ code: "CONFIG_INVALID_TYPE", path, message: "Harness capability entry must be an object." });
          continue;
        }
        const policy: {
          enabled?: boolean;
          liveSupported?: boolean;
          allowedCredentialModes?: readonly CredentialMode[];
        } = {};
        if (entry.enabled !== undefined) {
          if (typeof entry.enabled !== "boolean") {
            issues.push({ code: "CONFIG_INVALID_TYPE", path: `${path}.enabled`, message: "enabled must be a boolean." });
          } else {
            policy.enabled = entry.enabled;
          }
        }
        if (entry.liveSupported !== undefined) {
          if (typeof entry.liveSupported !== "boolean") {
            issues.push({ code: "CONFIG_INVALID_TYPE", path: `${path}.liveSupported`, message: "liveSupported must be a boolean." });
          } else {
            policy.liveSupported = entry.liveSupported;
          }
        }
        if (entry.allowedCredentialModes !== undefined) {
          if (!Array.isArray(entry.allowedCredentialModes) || !entry.allowedCredentialModes.every(isCredentialMode)) {
            issues.push({
              code: "CONFIG_INVALID_ENUM",
              path: `${path}.allowedCredentialModes`,
              message: `allowedCredentialModes must contain only: ${CREDENTIAL_MODES.join(", ")}.`,
            });
          } else {
            policy.allowedCredentialModes = entry.allowedCredentialModes;
          }
        }
        harnesses[key] = policy;
      }
    }
  }

  const models: Record<string, ModelVerificationEntry> = {};
  if (raw.models !== undefined) {
    if (!isRecord(raw.models)) {
      issues.push({ code: "CONFIG_INVALID_TYPE", path: "verifiedCapabilities.models", message: "models must be an object." });
    } else {
      for (const [key, entry] of Object.entries(raw.models)) {
        const path = `verifiedCapabilities.models.${key}`;
        if (!isRecord(entry) || typeof entry.verified !== "boolean") {
          issues.push({ code: "CONFIG_INVALID_TYPE", path, message: 'Each model verification entry must be an object with boolean "verified".' });
          continue;
        }
        if (entry.verifiedAt !== undefined && typeof entry.verifiedAt !== "string") {
          issues.push({ code: "CONFIG_INVALID_TYPE", path: `${path}.verifiedAt`, message: "verifiedAt must be a string." });
          continue;
        }
        if (entry.notes !== undefined && typeof entry.notes !== "string") {
          issues.push({ code: "CONFIG_INVALID_TYPE", path: `${path}.notes`, message: "notes must be a string." });
          continue;
        }
        models[key] = {
          verified: entry.verified,
          ...(entry.verifiedAt !== undefined ? { verifiedAt: entry.verifiedAt } : {}),
          ...(entry.notes !== undefined ? { notes: entry.notes } : {}),
        };
      }
    }
  }

  return { requireVerifiedModels, harnesses, models };
};

const parseRoleInputs = (
  raw: unknown,
  baseContainer: ContainerConfig,
  issues: ConfigIssue[],
): {
  readonly roles: Partial<Record<Role, RoleInputConfig>>;
  readonly roleContainers: Partial<Record<Role, RoleContainerOverride>>;
} => {
  const roles: Partial<Record<Role, RoleInputConfig>> = {};
  const roleContainers: Partial<Record<Role, RoleContainerOverride>> = {};
  if (raw === undefined) return { roles, roleContainers };
  if (!isRecord(raw)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path: "roles", message: '"roles" must be an object.' });
    return { roles, roleContainers };
  }

  for (const [key, entry] of Object.entries(raw)) {
    const path = `roles.${key}`;
    if (!isRole(key)) {
      issues.push({ code: "CONFIG_UNKNOWN_KEY", path, message: `Unknown role "${key}". Supported roles: ${ROLES.join(", ")}.` });
      continue;
    }
    if (entry === undefined) continue;
    if (!isRecord(entry)) {
      issues.push({ code: "CONFIG_INVALID_TYPE", path, message: `Role "${key}" configuration must be an object.` });
      continue;
    }

    const roleInput: {
      preset?: string;
      harness?: HarnessId;
      model?: string;
      underlyingModel?: string;
      effort?: (typeof REASONING_EFFORTS)[number];
      credentialMode?: CredentialMode;
      limits?: Partial<ExecutionLimits>;
    } = {};

    if (entry.preset !== undefined) {
      if (typeof entry.preset !== "string" || entry.preset.trim() === "") {
        issues.push({ code: "CONFIG_INVALID_VALUE", path: `${path}.preset`, message: "preset must be a non-empty string." });
      } else {
        roleInput.preset = entry.preset.trim();
      }
    }
    if (entry.harness !== undefined) {
      if (!isHarnessId(entry.harness)) {
        issues.push({
          code: "CONFIG_UNKNOWN_HARNESS",
          path: `${path}.harness`,
          message: `Unknown harness "${describeValue(entry.harness)}". Supported: ${HARNESS_IDS.join(", ")}.`,
        });
      } else {
        roleInput.harness = entry.harness;
      }
    }
    if (entry.model !== undefined) {
      if (!isValidModelId(entry.model)) {
        issues.push({ code: "CONFIG_INVALID_MODEL_ID", path: `${path}.model`, message: `Invalid model ID "${describeValue(entry.model)}".` });
      } else {
        roleInput.model = entry.model;
      }
    }
    if (entry.underlyingModel !== undefined) {
      if (!isValidModelId(entry.underlyingModel)) {
        issues.push({
          code: "CONFIG_INVALID_MODEL_ID",
          path: `${path}.underlyingModel`,
          message: `Invalid underlyingModel "${describeValue(entry.underlyingModel)}".`,
        });
      } else {
        roleInput.underlyingModel = entry.underlyingModel;
      }
    }
    if (entry.effort !== undefined) {
      if (!isReasoningEffort(entry.effort)) {
        issues.push({
          code: "CONFIG_INVALID_ENUM",
          path: `${path}.effort`,
          message: `effort must be one of: ${REASONING_EFFORTS.join(", ")}.`,
        });
      } else {
        roleInput.effort = entry.effort;
      }
    }
    if (entry.credentialMode !== undefined) {
      if (!isCredentialMode(entry.credentialMode)) {
        issues.push({
          code: "CONFIG_INVALID_ENUM",
          path: `${path}.credentialMode`,
          message: `credentialMode must be one of: ${CREDENTIAL_MODES.join(", ")}.`,
        });
      } else {
        roleInput.credentialMode = entry.credentialMode;
      }
    }
    if (entry.limits !== undefined) {
      if (!isRecord(entry.limits)) {
        issues.push({ code: "CONFIG_INVALID_TYPE", path: `${path}.limits`, message: "limits must be an object." });
      } else {
        const limits: { timeoutMs?: number; maxTurns?: number; maxBudgetUsd?: number } = {};
        if (entry.limits.timeoutMs !== undefined) {
          if (!isPositiveNumber(entry.limits.timeoutMs)) {
            issues.push({ code: "CONFIG_INVALID_LIMITS", path: `${path}.limits.timeoutMs`, message: "timeoutMs must be a positive number." });
          } else {
            limits.timeoutMs = entry.limits.timeoutMs;
          }
        }
        if (entry.limits.maxTurns !== undefined) {
          if (!isPositiveInteger(entry.limits.maxTurns)) {
            issues.push({ code: "CONFIG_INVALID_LIMITS", path: `${path}.limits.maxTurns`, message: "maxTurns must be a positive integer." });
          } else {
            limits.maxTurns = entry.limits.maxTurns;
          }
        }
        if (entry.limits.maxBudgetUsd !== undefined) {
          if (!isPositiveNumber(entry.limits.maxBudgetUsd)) {
            issues.push({ code: "CONFIG_INVALID_LIMITS", path: `${path}.limits.maxBudgetUsd`, message: "maxBudgetUsd must be a positive number." });
          } else {
            limits.maxBudgetUsd = entry.limits.maxBudgetUsd;
          }
        }
        roleInput.limits = limits;
      }
    }
    if (entry.container !== undefined) {
      if (!isRecord(entry.container)) {
        issues.push({ code: "CONFIG_INVALID_TYPE", path: `${path}.container`, message: "Role container override must be an object." });
      } else {
        const override: {
          resources?: ContainerResources;
          mounts?: readonly ContainerMount[];
          egress?: ContainerEgressConfig;
        } = {};
        if (entry.container.resources !== undefined) {
          override.resources = parseResources(entry.container.resources, `${path}.container.resources`, baseContainer.resources, issues);
        }
        if (entry.container.mounts !== undefined) {
          override.mounts = parseMounts(entry.container.mounts, `${path}.container.mounts`, issues);
        }
        if (entry.container.egress !== undefined) {
          override.egress = parseEgress(entry.container.egress, `${path}.container.egress`, baseContainer.egress, issues);
        }
        roleContainers[key] = override;
      }
    }

    roles[key] = roleInput;
  }

  return { roles, roleContainers };
};

const parseChecks = (raw: unknown, issues: ConfigIssue[]): ChecksConfig => {
  if (raw === undefined) return { timeoutMs: DEFAULT_CHECKS_TIMEOUT_MS };
  if (!isRecord(raw)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path: "checks", message: '"checks" must be an object.' });
    return { timeoutMs: DEFAULT_CHECKS_TIMEOUT_MS };
  }
  let command: string | undefined;
  if (raw.command !== undefined) {
    if (typeof raw.command !== "string" || raw.command.trim() === "") {
      issues.push({ code: "CONFIG_INVALID_VALUE", path: "checks.command", message: "checks.command must be a non-empty string." });
    } else {
      command = raw.command.trim();
    }
  }
  let timeoutMs = DEFAULT_CHECKS_TIMEOUT_MS;
  if (raw.timeoutMs !== undefined) {
    if (!isPositiveNumber(raw.timeoutMs)) {
      issues.push({ code: "CONFIG_INVALID_VALUE", path: "checks.timeoutMs", message: "checks.timeoutMs must be a positive number." });
    } else {
      timeoutMs = raw.timeoutMs;
    }
  }
  return { ...(command !== undefined ? { command } : {}), timeoutMs };
};

const parseTracker = (raw: unknown, issues: ConfigIssue[]): TrackerConfig => {
  if (raw === undefined) return { type: "github-issues", ticketFilter: "leaf" };
  if (!isRecord(raw)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path: "tracker", message: '"tracker" must be an object.' });
    return { type: "github-issues", ticketFilter: "leaf" };
  }
  let type: TrackerType = "github-issues";
  if (raw.type !== undefined) {
    if (typeof raw.type !== "string" || !(TRACKER_TYPES as readonly string[]).includes(raw.type)) {
      issues.push({
        code: "CONFIG_INVALID_ENUM",
        path: "tracker.type",
        message: `tracker.type must be one of: ${TRACKER_TYPES.join(", ")}.`,
      });
    } else {
      type = raw.type as TrackerType;
    }
  }
  let ticketFilter: TicketFilter = "leaf";
  if (raw.ticketFilter !== undefined) {
    if (typeof raw.ticketFilter !== "string" || !(TICKET_FILTERS as readonly string[]).includes(raw.ticketFilter)) {
      issues.push({
        code: "CONFIG_INVALID_ENUM",
        path: "tracker.ticketFilter",
        message: `tracker.ticketFilter must be one of: ${TICKET_FILTERS.join(", ")}.`,
      });
    } else {
      ticketFilter = raw.ticketFilter as TicketFilter;
    }
  }
  let teamKey: string | undefined;
  if (raw.teamKey !== undefined) {
    if (typeof raw.teamKey !== "string" || raw.teamKey.trim() === "") {
      issues.push({ code: "CONFIG_INVALID_VALUE", path: "tracker.teamKey", message: "tracker.teamKey must be a non-empty string." });
    } else {
      teamKey = raw.teamKey.trim();
    }
  }
  let directory: string | undefined;
  if (raw.directory !== undefined) {
    if (typeof raw.directory !== "string" || raw.directory.trim() === "") {
      issues.push({ code: "CONFIG_INVALID_VALUE", path: "tracker.directory", message: "tracker.directory must be a non-empty string." });
    } else {
      directory = raw.directory.trim();
    }
  }
  let labelPrefix: string | undefined;
  if (raw.labelPrefix !== undefined) {
    if (typeof raw.labelPrefix !== "string" || raw.labelPrefix.trim() === "") {
      issues.push({ code: "CONFIG_INVALID_VALUE", path: "tracker.labelPrefix", message: "tracker.labelPrefix must be a non-empty string." });
    } else {
      labelPrefix = raw.labelPrefix.trim();
    }
  }
  let labels: Record<string, string> | undefined;
  if (raw.labels !== undefined) {
    if (!isRecord(raw.labels)) {
      issues.push({ code: "CONFIG_INVALID_TYPE", path: "tracker.labels", message: "tracker.labels must be a string map." });
    } else {
      labels = {};
      for (const [k, v] of Object.entries(raw.labels)) {
        if (typeof v !== "string" || v.trim() === "") {
          issues.push({ code: "CONFIG_INVALID_VALUE", path: `tracker.labels.${k}`, message: "Label values must be non-empty strings." });
        } else {
          labels[k] = v.trim();
        }
      }
    }
  }
  let lightweightStack: boolean | undefined;
  if (raw.lightweightStack !== undefined) {
    if (typeof raw.lightweightStack !== "boolean") {
      issues.push({
        code: "CONFIG_INVALID_TYPE",
        path: "tracker.lightweightStack",
        message: "tracker.lightweightStack must be a boolean.",
      });
    } else {
      lightweightStack = raw.lightweightStack;
    }
  }
  return {
    type,
    ticketFilter,
    ...(teamKey !== undefined ? { teamKey } : {}),
    ...(directory !== undefined ? { directory } : {}),
    ...(labelPrefix !== undefined ? { labelPrefix } : {}),
    ...(labels !== undefined ? { labels } : {}),
    ...(lightweightStack !== undefined ? { lightweightStack } : {}),
  };
};

const parseOptionalText = (raw: unknown, path: string, issues: ConfigIssue[]): string | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
  issues.push({ code: "CONFIG_INVALID_VALUE", path, message: `${path} must be a non-empty string.` });
  return undefined;
};

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const CREDENTIAL_HEADER_PATTERN = /auth|token|secret|key|cookie|password/i;

/** A host variable a notifier or ledger may read. Model and GitHub credentials are never handed on. */
const parseForwardedEnvName = (
  raw: unknown,
  path: string,
  issues: ConfigIssue[],
  registry: HarnessRegistry,
): string | undefined => {
  if (typeof raw !== "string" || !ENV_NAME_PATTERN.test(raw)) {
    issues.push({ code: "CONFIG_INVALID_VALUE", path, message: `${path} must be an environment variable name.` });
    return undefined;
  }
  if (
    /^(SANDCASTLE|FACTORY)_/i.test(raw) ||
    isGitHubCredentialName(raw) ||
    (HOST_ONLY_SECRET_KEYS as readonly string[]).includes(raw) ||
    (PROVIDER_SECRET_KEYS as readonly string[]).includes(raw) ||
    allProviderCredentialNames(registry).includes(raw)
  ) {
    issues.push({
      code: "CONFIG_INVALID_VALUE",
      path,
      message: `${raw} is a model or repository credential and must not be handed to an external receiver. Use a separate credential.`,
    });
    return undefined;
  }
  return raw;
};

const parseHeaders = (
  raw: unknown,
  path: string,
  issues: ConfigIssue[],
  parseValue: (name: string, value: unknown, path: string) => string | undefined,
): Readonly<Record<string, string>> | undefined => {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path, message: `${path} must be an object.` });
    return undefined;
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    const headerPath = `${path}.${name}`;
    if (!HEADER_NAME_PATTERN.test(name)) {
      issues.push({ code: "CONFIG_INVALID_VALUE", path: headerPath, message: `"${name}" is not a valid HTTP header name.` });
      continue;
    }
    const parsed = parseValue(name, value, headerPath);
    if (parsed !== undefined) headers[name] = parsed;
  }
  return headers;
};

const parseWebhookTarget = (
  entry: Record<string, unknown>,
  path: string,
  issues: ConfigIssue[],
  registry: HarnessRegistry,
): NotifierTarget => {
  let url: string | undefined;
  let urlEnv: string | undefined;
  if ((entry.url === undefined) === (entry.urlEnv === undefined)) {
    issues.push({ code: "CONFIG_INVALID_VALUE", path: `${path}.url`, message: "Webhook target requires exactly one of url or urlEnv." });
  } else if (entry.urlEnv !== undefined) {
    urlEnv = parseForwardedEnvName(entry.urlEnv, `${path}.urlEnv`, issues, registry);
  } else if (typeof entry.url !== "string" || !/^https:\/\/[^\s]+$/.test(entry.url)) {
    issues.push({ code: "CONFIG_INVALID_VALUE", path: `${path}.url`, message: "Webhook target requires a valid https:// URL." });
  } else {
    url = entry.url;
  }
  const headers = parseHeaders(entry.headers, `${path}.headers`, issues, (name, value, headerPath) => {
    if (CREDENTIAL_HEADER_PATTERN.test(name)) {
      issues.push({
        code: "CONFIG_INVALID_VALUE",
        path: headerPath,
        message: `Header "${name}" looks like a credential. Name an environment variable for it in headerEnv instead.`,
      });
      return undefined;
    }
    if (typeof value !== "string" || /[\r\n\0]/.test(value)) {
      issues.push({ code: "CONFIG_INVALID_VALUE", path: headerPath, message: "Header values must be single-line strings." });
      return undefined;
    }
    return value;
  });
  const headerEnv = parseHeaders(entry.headerEnv, `${path}.headerEnv`, issues, (_name, value, headerPath) =>
    parseForwardedEnvName(value, headerPath, issues, registry),
  );
  return {
    type: "webhook",
    ...(url === undefined ? {} : { url }),
    ...(urlEnv === undefined ? {} : { urlEnv }),
    ...(headers === undefined ? {} : { headers }),
    ...(headerEnv === undefined ? {} : { headerEnv }),
  };
};

const parseNotifier = (raw: unknown, issues: ConfigIssue[], registry: HarnessRegistry): NotifierConfig => {
  if (raw === undefined) return { targets: [] };
  if (!isRecord(raw)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path: "notifier", message: '"notifier" must be an object.' });
    return { targets: [] };
  }
  if (raw.targets === undefined) return { targets: [] };
  if (!Array.isArray(raw.targets)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path: "notifier.targets", message: "notifier.targets must be an array." });
    return { targets: [] };
  }
  const targets: NotifierTarget[] = [];
  for (let index = 0; index < raw.targets.length; index += 1) {
    const entry: unknown = raw.targets[index];
    const path = `notifier.targets[${index}]`;
    if (!isRecord(entry) || typeof entry.type !== "string") {
      issues.push({ code: "CONFIG_INVALID_TYPE", path, message: "Each notifier target must be an object with a type." });
      continue;
    }
    if (entry.type === "github-summary") {
      targets.push({ type: "github-summary" });
    } else if (entry.type === "local") {
      const rawFile = parseOptionalText(entry.file, `${path}.file`, issues);
      let file = rawFile;
      if (rawFile !== undefined && !isSafeRelativePath(rawFile)) {
        issues.push({
          code: "CONFIG_INVALID_VALUE",
          path: `${path}.file`,
          message: `Local alert file "${rawFile}" must be a relative path inside the repository without ".." segments.`,
        });
        file = undefined;
      }
      const command = parseOptionalText(entry.command, `${path}.command`, issues);
      targets.push({
        type: "local",
        ...(file === undefined ? {} : { file }),
        ...(command === undefined ? {} : { command }),
      });
    } else if (entry.type === "webhook") {
      targets.push(parseWebhookTarget(entry, path, issues, registry));
    } else {
      issues.push({ code: "CONFIG_INVALID_ENUM", path: `${path}.type`, message: `Unsupported notifier target type "${entry.type}".` });
    }
  }
  return { targets };
};

const parseStack = (raw: unknown, issues: ConfigIssue[]): StackConfig => {
  const defaults: StackConfig = { mode: "branch", maxStacks: 3, maxPullsPerStack: 5, autoDrain: false };
  if (raw === undefined) return defaults;
  if (!isRecord(raw)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path: "stack", message: '"stack" must be an object.' });
    return defaults;
  }
  let mode: StackMode = defaults.mode;
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== "string" || !(STACK_MODES as readonly string[]).includes(raw.mode)) {
      issues.push({ code: "CONFIG_INVALID_ENUM", path: "stack.mode", message: `stack.mode must be one of: ${STACK_MODES.join(", ")}.` });
    } else {
      mode = raw.mode as StackMode;
    }
  }
  let maxStacks = defaults.maxStacks;
  if (raw.maxStacks !== undefined) {
    if (!isPositiveInteger(raw.maxStacks) || raw.maxStacks > 50) {
      issues.push({ code: "CONFIG_INVALID_VALUE", path: "stack.maxStacks", message: "stack.maxStacks must be an integer between 1 and 50." });
    } else {
      maxStacks = raw.maxStacks;
    }
  }
  let maxPullsPerStack = defaults.maxPullsPerStack;
  if (raw.maxPullsPerStack !== undefined) {
    if (!isPositiveInteger(raw.maxPullsPerStack) || raw.maxPullsPerStack > 50) {
      issues.push({
        code: "CONFIG_INVALID_VALUE",
        path: "stack.maxPullsPerStack",
        message: "stack.maxPullsPerStack must be an integer between 1 and 50.",
      });
    } else {
      maxPullsPerStack = raw.maxPullsPerStack;
    }
  }
  let autoDrain = defaults.autoDrain;
  if (raw.autoDrain !== undefined) {
    if (typeof raw.autoDrain !== "boolean") {
      issues.push({ code: "CONFIG_INVALID_TYPE", path: "stack.autoDrain", message: "stack.autoDrain must be a boolean." });
    } else {
      autoDrain = raw.autoDrain;
    }
  }
  const optionalLimit = (key: "maxChangeRequestFixCycles" | "maxTicketsPerDrain", max: number): number | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (isPositiveInteger(value) && value <= max) return value;
    issues.push({ code: "CONFIG_INVALID_VALUE", path: `stack.${key}`, message: `stack.${key} must be an integer between 1 and ${max}.` });
    return undefined;
  };
  const maxChangeRequestFixCycles = optionalLimit("maxChangeRequestFixCycles", 10);
  const maxTicketsPerDrain = optionalLimit("maxTicketsPerDrain", 100);
  return {
    mode,
    maxStacks,
    maxPullsPerStack,
    autoDrain,
    ...(maxChangeRequestFixCycles === undefined ? {} : { maxChangeRequestFixCycles }),
    ...(maxTicketsPerDrain === undefined ? {} : { maxTicketsPerDrain }),
  };
};

const parseBookend = (raw: unknown, issues: ConfigIssue[], registry: HarnessRegistry): BookendConfig => {
  if (raw === undefined) return { enabled: false };
  if (!isRecord(raw)) {
    issues.push({ code: "CONFIG_INVALID_TYPE", path: "bookend", message: '"bookend" must be an object.' });
    return { enabled: false };
  }
  let enabled = false;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      issues.push({ code: "CONFIG_INVALID_TYPE", path: "bookend.enabled", message: "bookend.enabled must be a boolean." });
    } else {
      enabled = raw.enabled;
    }
  }
  let beginCommand: string | undefined;
  if (raw.beginCommand !== undefined) {
    if (typeof raw.beginCommand !== "string" || raw.beginCommand.trim() === "") {
      issues.push({ code: "CONFIG_INVALID_VALUE", path: "bookend.beginCommand", message: "bookend.beginCommand must be a non-empty string." });
    } else {
      beginCommand = raw.beginCommand.trim();
    }
  }
  let endCommand: string | undefined;
  if (raw.endCommand !== undefined) {
    if (typeof raw.endCommand !== "string" || raw.endCommand.trim() === "") {
      issues.push({ code: "CONFIG_INVALID_VALUE", path: "bookend.endCommand", message: "bookend.endCommand must be a non-empty string." });
    } else {
      endCommand = raw.endCommand.trim();
    }
  }
  let env: string[] | undefined;
  if (raw.env !== undefined) {
    if (!Array.isArray(raw.env)) {
      issues.push({ code: "CONFIG_INVALID_TYPE", path: "bookend.env", message: "bookend.env must be an array of variable names." });
    } else {
      env = raw.env.flatMap((name: unknown, index) => parseForwardedEnvName(name, `bookend.env[${index}]`, issues, registry) ?? []);
    }
  }
  if (enabled && beginCommand === undefined && endCommand === undefined) {
    issues.push({
      code: "CONFIG_BOOKEND_CONFLICT",
      path: "bookend",
      message: "bookend.enabled is true, but neither beginCommand nor endCommand is configured.",
    });
  }
  return {
    enabled,
    ...(beginCommand !== undefined ? { beginCommand } : {}),
    ...(endCommand !== undefined ? { endCommand } : {}),
    ...(env !== undefined ? { env } : {}),
  };
};

/** Parses and validates a raw project configuration object into a fully resolved runner config. */
export const parseRunnerConfig = (raw: unknown, baseRegistry: HarnessRegistry = getDefaultRegistry()): ConfigValidationResult => {
  if (!isRecord(raw)) {
    return {
      ok: false,
      issues: [{ code: "CONFIG_INVALID_ROOT", path: "", message: "Configuration must be a JSON object." }],
    };
  }

  const issues: ConfigIssue[] = [];

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      issues.push({
        code: "CONFIG_UNKNOWN_KEY",
        path: key,
        message: `Unknown top-level configuration key "${key}".`,
      });
    }
  }

  if (raw.schemaVersion !== undefined && raw.schemaVersion !== CONFIG_SCHEMA_VERSION) {
    issues.push({
      code: "CONFIG_UNSUPPORTED_SCHEMA_VERSION",
      path: "schemaVersion",
      message: `Unsupported schemaVersion "${describeValue(raw.schemaVersion)}". Expected ${CONFIG_SCHEMA_VERSION}.`,
    });
  }

  let requireDistinctReviewer = true;
  if (raw.requireDistinctReviewer !== undefined) {
    if (typeof raw.requireDistinctReviewer !== "boolean") {
      issues.push({ code: "CONFIG_INVALID_TYPE", path: "requireDistinctReviewer", message: "requireDistinctReviewer must be a boolean." });
    } else {
      requireDistinctReviewer = raw.requireDistinctReviewer;
    }
  }

  let allowUnprotectedDefaultBranch = false;
  if (raw.allowUnprotectedDefaultBranch !== undefined) {
    if (typeof raw.allowUnprotectedDefaultBranch !== "boolean") {
      issues.push({
        code: "CONFIG_INVALID_TYPE",
        path: "allowUnprotectedDefaultBranch",
        message: "allowUnprotectedDefaultBranch must be a boolean.",
      });
    } else {
      allowUnprotectedDefaultBranch = raw.allowUnprotectedDefaultBranch;
    }
  }

  let maxFixCycles = DEFAULT_MAX_FIX_CYCLES;
  if (raw.maxFixCycles !== undefined) {
    if (!isNonNegativeInteger(raw.maxFixCycles) || raw.maxFixCycles > 10) {
      issues.push({ code: "CONFIG_INVALID_VALUE", path: "maxFixCycles", message: "maxFixCycles must be an integer between 0 and 10." });
    } else {
      maxFixCycles = raw.maxFixCycles;
    }
  }

  let maxReviewParseRetries = DEFAULT_MAX_REVIEW_PARSE_RETRIES;
  if (raw.maxReviewParseRetries !== undefined) {
    if (!isNonNegativeInteger(raw.maxReviewParseRetries) || raw.maxReviewParseRetries > 5) {
      issues.push({
        code: "CONFIG_INVALID_VALUE",
        path: "maxReviewParseRetries",
        message: "maxReviewParseRetries must be an integer between 0 and 5.",
      });
    } else {
      maxReviewParseRetries = raw.maxReviewParseRetries;
    }
  }

  let prCopyMode: PrCopyMode = "llm";
  if (raw.prCopyMode !== undefined) {
    if (typeof raw.prCopyMode !== "string" || !(PR_COPY_MODES as readonly string[]).includes(raw.prCopyMode)) {
      issues.push({
        code: "CONFIG_INVALID_ENUM",
        path: "prCopyMode",
        message: `prCopyMode must be one of: ${PR_COPY_MODES.join(", ")}.`,
      });
    } else {
      prCopyMode = raw.prCopyMode as PrCopyMode;
    }
  }

  const container = parseContainerConfig(raw.container, issues);
  const registryOverrides = parseRegistryOverrides(raw.registry, issues);

  let effectiveRegistry = baseRegistry;
  if (registryOverrides !== undefined) {
    const merged = applyRegistryOverrides(baseRegistry, registryOverrides);
    if (!merged.ok) {
      issues.push(...merged.issues);
    } else {
      effectiveRegistry = merged.registry;
    }
  }

  const verifiedCapabilities = parseVerifiedCapabilities(raw.verifiedCapabilities, issues);
  const { roles: roleInputs, roleContainers } = parseRoleInputs(raw.roles, container, issues);
  const checks = parseChecks(raw.checks, issues);
  const tracker = parseTracker(raw.tracker, issues);
  const notifier = parseNotifier(raw.notifier, issues, effectiveRegistry);
  const stack = parseStack(raw.stack, issues);
  const bookend = parseBookend(raw.bookend, issues, effectiveRegistry);

  const resolvedRoles = resolveRoleAssignments(effectiveRegistry, {
    roles: roleInputs,
    requireDistinctReviewer,
    prCopyMode,
    verifiedCapabilities,
  });

  if (!resolvedRoles.ok) {
    issues.push(...resolvedRoles.issues);
  }

  if (issues.length > 0 || !resolvedRoles.ok) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    config: {
      schemaVersion: CONFIG_SCHEMA_VERSION,
      requireDistinctReviewer,
      allowUnprotectedDefaultBranch,
      maxFixCycles,
      maxReviewParseRetries,
      prCopyMode,
      registry: effectiveRegistry,
      roles: resolvedRoles.assignments,
      roleContainers,
      container,
      verifiedCapabilities,
      checks,
      tracker,
      notifier,
      stack,
      bookend,
    },
  };
};
