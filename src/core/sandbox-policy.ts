/**
 * Pure declarative sandbox hardening policy, resource resolution, egress
 * profile computation, and Sandcastle 0.19.0 timeout workaround helpers.
 *
 * Contains zero I/O and zero `@ai-hero/sandcastle` imports; the thin adapter in
 * `src/adapters/sandcastle-sandbox.ts` translates `SandboxContainerSpec` into
 * Docker or Podman options.
 */
import type { PhaseLimits } from "./bounded-sandbox.ts";
import {
  DEFAULT_CONTAINER_RESOURCES,
  type ContainerEgressConfig,
  type ContainerMount,
  type ContainerResources,
  type ContainerRuntime,
  type EgressProfile,
  type ResolvedRunnerConfig,
} from "./config-schema.ts";
import { checkContainerEnv, checkSecretFreeEnv } from "./credential-guard.ts";
import {
  credentialModeFromEnv,
  egressHostsFor,
  getDefaultRegistry,
  type CredentialMode,
  type HarnessId,
  type HarnessRegistry,
  type Role,
} from "./harness-registry.ts";

/** Always drop every Linux capability inside every sandbox container. */
export const CONTAINER_CAP_DROP = ["ALL"] as const;

/** Prevent any process inside the sandbox from escalating privileges. */
export const CONTAINER_SECURITY_RUN_ARGS = ["--security-opt", "no-new-privileges"] as const;

/** Default POSIX `timeout` wrapper bound for sandbox setup hooks. */
export const DEFAULT_HOOK_TIMEOUT_SECONDS = 30;

/** Default container image tag when none is configured. */
export const DEFAULT_SANDBOX_IMAGE = "sandcastle-runner:local";

const FORBIDDEN_RUN_ARG_PREFIXES = [
  "--privileged",
  "--cap-add",
  "--network=host",
  "--net=host",
  "--pid=host",
  "--ipc=host",
  "--userns=host",
  "--security-opt=seccomp=unconfined",
  "--security-opt=apparmor=unconfined",
  // Mounts and env must go through the validated spec.mounts / spec.env fields.
  "--volume",
  "--volumes-from",
  "--mount",
  "--device",
  "--env",
  "--env-file",
] as const;

/** A `--security-opt` value that turns off seccomp, AppArmor, SELinux labels, or no-new-privileges. */
const weakensSecurityOpt = (value: string): boolean => {
  const lower = value.trim().toLowerCase();
  return lower.includes("unconfined") || /^no-new-privileges[=:]false$/.test(lower) || /^label[=:]disable$/.test(lower);
};

/** Short-flag clusters such as `-v`, `-e`, `-dv`, or `-eNAME=value` that add a mount or env var. */
const SHORT_MOUNT_OR_ENV_FLAG = /^-[a-z]*[ve]/i;

const FORBIDDEN_MOUNT_PATTERNS = [
  /(^|\/)docker\.sock$/i,
  /(^|\/)podman\.sock$/i,
  /(^|\/)containerd\.sock$/i,
  /^\/etc\/shadow$/i,
  /^\/etc\/passwd$/i,
  /^\/proc(\/|$)/i,
  /^\/sys(\/|$)/i,
];

export interface ResolvedEgressPolicy {
  readonly profile: EgressProfile;
  readonly networkMode: "none" | "restricted" | "default";
  readonly allowedHosts: readonly string[];
  /** Optional runtime network name when egress is enforced via a pre-created restricted network. */
  readonly networkName?: string;
}

export type SandboxCredentialPolicy =
  | { readonly kind: "harness"; readonly harness: HarnessId; readonly credentialMode?: CredentialMode }
  | { readonly kind: "secret-free" };

export interface SandboxContainerSpec {
  readonly runtime: ContainerRuntime;
  readonly imageName: string;
  readonly capDrop: readonly ["ALL"];
  readonly runArgs: readonly string[];
  readonly resources: ContainerResources;
  readonly mounts: readonly ContainerMount[];
  readonly egress: ResolvedEgressPolicy;
  readonly env: Readonly<Record<string, string>>;
  readonly credentialPolicy: SandboxCredentialPolicy;
  readonly containerUid?: number;
  readonly containerGid?: number;
  readonly selinuxLabel?: "z" | "Z" | false;
  readonly podmanUserns?: "keep-id" | false;
}

export interface BuildSandboxSpecInput {
  readonly config?: ResolvedRunnerConfig;
  readonly role?: Role;
  readonly runtime?: ContainerRuntime;
  readonly imageName?: string;
  readonly resources?: ContainerResources;
  readonly mounts?: readonly ContainerMount[];
  readonly egress?: ContainerEgressConfig;
  readonly egressNetworkName?: string;
  readonly extraRunArgs?: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly credentialPolicy: SandboxCredentialPolicy;
  readonly registry?: HarnessRegistry;
  readonly containerUid?: number;
  readonly containerGid?: number;
  readonly selinuxLabel?: "z" | "Z" | false;
  readonly podmanUserns?: "keep-id" | false;
}

export type BuildSandboxSpecResult =
  | { readonly ok: true; readonly spec: SandboxContainerSpec }
  | { readonly ok: false; readonly problems: readonly string[] };

/**
 * Sandcastle 0.19.0 ignores a setup hook's `timeoutMs`, so every hook command
 * is wrapped with POSIX `timeout <seconds> ...`.
 */
export const wrapHookCommand = (command: string, timeoutSeconds = DEFAULT_HOOK_TIMEOUT_SECONDS): string => {
  const seconds = Math.max(1, Math.ceil(timeoutSeconds));
  return `timeout ${seconds} ${command}`;
};

/**
 * Positions Sandcastle's own idle timeout past the orchestrator's `taskMs`
 * limit so `withDeadline` / `AbortSignal` controls task cutoffs deterministically.
 */
export const sandboxRunTimeouts = (limits: Pick<PhaseLimits, "taskMs">) => ({
  idleTimeoutSeconds: Math.ceil(limits.taskMs / 1_000) + 30,
  completionTimeoutSeconds: 10,
});

/** Resolves effective container egress rules for a role/harness. */
export const resolveEgressPolicy = (
  egress: ContainerEgressConfig,
  harness?: HarnessId,
  registry: HarnessRegistry = getDefaultRegistry(),
  networkName?: string,
  credentialMode?: CredentialMode,
): ResolvedEgressPolicy => {
  if (egress.profile === "none") {
    return { profile: "none", networkMode: "none", allowedHosts: [] };
  }
  if (egress.profile === "unrestricted") {
    return { profile: "unrestricted", networkMode: "default", allowedHosts: [] };
  }
  const hosts = new Set<string>();
  if (egress.profile === "provider-only" && harness !== undefined) {
    for (const host of egressHostsFor(registry.harnesses[harness], credentialMode)) {
      hosts.add(host.toLowerCase());
    }
  }
  for (const host of egress.allowedHosts) {
    hosts.add(host.toLowerCase());
  }
  return {
    profile: egress.profile,
    networkMode: "restricted",
    allowedHosts: [...hosts],
    ...(networkName !== undefined && networkName.trim() !== "" ? { networkName: networkName.trim() } : {}),
  };
};

const isForbiddenMountPath = (value: string): boolean => {
  const normalized = value.replace(/\\/g, "/").trim();
  return FORBIDDEN_MOUNT_PATTERNS.some((pattern) => pattern.test(normalized));
};

const validateExtraRunArgs = (extraRunArgs: readonly string[]): string[] => {
  const problems: string[] = [];
  for (let index = 0; index < extraRunArgs.length; index += 1) {
    const arg = (extraRunArgs[index] ?? "").trim();
    const lower = arg.toLowerCase();
    for (const forbidden of FORBIDDEN_RUN_ARG_PREFIXES) {
      if (lower === forbidden || lower.startsWith(`${forbidden}=`)) {
        problems.push(`Container runArg "${arg}" weakens sandbox isolation and is forbidden.`);
      }
    }
    if (!arg.startsWith("--") && SHORT_MOUNT_OR_ENV_FLAG.test(arg)) {
      problems.push(`Container runArg "${arg}" bypasses mount and environment validation and is forbidden.`);
    }
    const securityOpt = lower === "--security-opt" ? (extraRunArgs[index + 1] ?? "") : lower.startsWith("--security-opt=") ? arg.slice("--security-opt=".length) : undefined;
    if (securityOpt !== undefined && weakensSecurityOpt(securityOpt)) {
      problems.push(`Container runArg "--security-opt ${securityOpt.trim()}" weakens sandbox isolation and is forbidden.`);
    }
    if ((lower === "--network" || lower === "--net" || lower === "--pid" || lower === "--ipc" || lower === "--userns") && (extraRunArgs[index + 1] ?? "").trim().toLowerCase() === "host") {
      problems.push(`Container runArg "${arg} host" weakens sandbox isolation and is forbidden.`);
    }
  }
  return problems;
};

const validateMounts = (mounts: readonly ContainerMount[]): string[] => {
  const problems: string[] = [];
  const seenTargets = new Set<string>();
  for (const mount of mounts) {
    if (mount.source.trim() === "" || mount.target.trim() === "") {
      problems.push("Mount requires non-empty source and target paths.");
      continue;
    }
    if (!mount.target.startsWith("/") || mount.target.split("/").includes("..")) {
      problems.push(`Mount target "${mount.target}" must be an absolute path without ".." segments.`);
    }
    if (isForbiddenMountPath(mount.source) || isForbiddenMountPath(mount.target)) {
      problems.push(`Mount "${mount.source}" -> "${mount.target}" targets a forbidden host socket or system path.`);
    }
    if (seenTargets.has(mount.target)) {
      problems.push(`Duplicate container mount target "${mount.target}".`);
    }
    seenTargets.add(mount.target);
  }
  return problems;
};

/**
 * Validates and assembles a hardened `SandboxContainerSpec` from project/role
 * config and explicit overrides.
 */
export const buildSandboxSpec = (input: BuildSandboxSpecInput): BuildSandboxSpecResult => {
  const registry = input.registry ?? input.config?.registry ?? getDefaultRegistry();
  const roleOverride = input.role !== undefined ? input.config?.roleContainers[input.role] : undefined;

  const runtime = input.runtime ?? input.config?.container.runtime ?? "docker";
  const imageName = (input.imageName ?? input.config?.container.image ?? DEFAULT_SANDBOX_IMAGE).trim();
  const resources = input.resources ?? roleOverride?.resources ?? input.config?.container.resources ?? DEFAULT_CONTAINER_RESOURCES;
  const mounts = input.mounts ?? roleOverride?.mounts ?? input.config?.container.mounts ?? [];
  const rawEgress = input.egress ?? roleOverride?.egress ?? input.config?.container.egress ?? { profile: "provider-only", allowedHosts: [] };
  const policy = input.credentialPolicy;
  const egress =
    policy.kind === "harness"
      ? resolveEgressPolicy(
          rawEgress,
          policy.harness,
          registry,
          input.egressNetworkName,
          policy.credentialMode ?? credentialModeFromEnv(registry, policy.harness, input.env),
        )
      : resolveEgressPolicy(rawEgress, undefined, registry, input.egressNetworkName);

  const problems: string[] = [];
  if (imageName === "" || /\s/.test(imageName)) {
    problems.push(`Invalid container image name "${imageName}".`);
  }
  if (egress.profile === "custom" && egress.allowedHosts.length === 0) {
    problems.push('Egress profile "custom" requires at least one allowed host.');
  }
  problems.push(...validateMounts(mounts));
  problems.push(...validateExtraRunArgs(input.extraRunArgs ?? []));

  if (input.credentialPolicy.kind === "secret-free") {
    problems.push(...checkSecretFreeEnv(input.env, registry));
  } else {
    problems.push(
      ...checkContainerEnv(input.credentialPolicy.harness, input.env, {
        registry,
        ...(input.credentialPolicy.credentialMode !== undefined
          ? { credentialMode: input.credentialPolicy.credentialMode }
          : {}),
      }),
    );
  }

  if (problems.length > 0) return { ok: false, problems };

  const runArgs: string[] = [...CONTAINER_SECURITY_RUN_ARGS, ...(input.extraRunArgs ?? [])];

  return {
    ok: true,
    spec: {
      runtime,
      imageName,
      capDrop: CONTAINER_CAP_DROP,
      runArgs,
      resources,
      mounts,
      egress,
      env: { ...input.env },
      credentialPolicy: input.credentialPolicy,
      ...(input.containerUid !== undefined ? { containerUid: input.containerUid } : {}),
      ...(input.containerGid !== undefined ? { containerGid: input.containerGid } : {}),
      ...(input.selinuxLabel !== undefined ? { selinuxLabel: input.selinuxLabel } : {}),
      ...(input.podmanUserns !== undefined ? { podmanUserns: input.podmanUserns } : {}),
    },
  };
};
