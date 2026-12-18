/**
 * Pure policy, secret-free environment guard, and hardened CLI argument builder
 * for running project verification checks inside a fresh, completely secret-free
 * Docker or Podman container separate from any model container.
 */
import {
  DEFAULT_CONTAINER_RESOURCES,
  type ContainerResources,
  type ContainerRuntime,
} from "./config-schema.ts";
import { isPositiveInteger, isPositiveNumber } from "./primitives.ts";
import { isSecretEnvKey } from "./secret-names.ts";

/** Allow-list of host variables the container CLI itself may need (never forwarded into the container). */
export const CONTAINER_CLI_HOST_VARIABLES = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "DOCKER_HOST",
  "DOCKER_CONFIG",
  "DOCKER_CONTEXT",
  "CONTAINER_HOST",
  "CONTAINER_SSHKEY",
  "PODMAN_USERNS",
] as const;

export interface CheckContainerSpec {
  readonly runtime: ContainerRuntime;
  readonly image: string;
  /** Clean, git-less host directory containing a checkout of the exact commit to verify. */
  readonly workspaceHostDir: string;
  /** Working directory inside the container. Defaults to `/workspace`. */
  readonly containerWorkdir?: string;
  /** Shell command to execute inside `containerWorkdir` via `sh -c`. */
  readonly command: string;
  readonly timeoutMs: number;
  readonly resources?: ContainerResources;
  /** Network mode inside the check container. Defaults to `none` (no network access). */
  readonly network?: "none" | "default";
  /** Explicit non-secret environment variables forwarded into the container. */
  readonly env?: Readonly<Record<string, string>>;
  /** Unique container name used for deterministic `rm -f` cleanup on timeout. */
  readonly containerName: string;
  /** Optional `uid:gid` user spec for container execution. */
  readonly user?: string;
  /** When true, append `:z` SELinux relabeling option to the workspace bind mount. */
  readonly selinuxLabel?: boolean;
}

export type CheckEnvValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly violations: readonly string[] };

export type BuildCheckContainerResult =
  | { readonly ok: true; readonly runtime: ContainerRuntime; readonly containerName: string; readonly args: readonly string[] }
  | { readonly ok: false; readonly errors: readonly string[] };

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CONTAINER_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

/**
 * Extracts only allow-listed container CLI variables from the host environment
 * so model credentials and GitHub tokens never reach `docker` / `podman`.
 */
export const containerCliEnvironment = (
  host: Readonly<Record<string, string | undefined>>,
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const name of CONTAINER_CLI_HOST_VARIABLES) {
    const value = host[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
};

/**
 * Validates that every variable passed into the secret-free check container
 * has a valid name and is NOT a GitHub token, model provider credential, or
 * secret-like key — regardless of whether its value is empty or non-empty.
 */
export const validateCheckContainerEnv = (
  env: Readonly<Record<string, string>> = {},
): CheckEnvValidation => {
  const violations: string[] = [];
  for (const key of Object.keys(env)) {
    if (!ENV_KEY_PATTERN.test(key)) {
      violations.push(`invalid environment variable name "${key}"`);
      continue;
    }
    if (isSecretEnvKey(key)) {
      violations.push(`forbidden secret-like environment variable "${key}" cannot enter a secret-free check container`);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations };
};

const parentPosixDir = (posixPath: string): string => {
  const trimmed = posixPath.replace(/\/+$/, "");
  const lastSlash = trimmed.lastIndexOf("/");
  if (lastSlash <= 0) return "/";
  return trimmed.slice(0, lastSlash);
};

/**
 * Builds hardened, secret-free `docker run` / `podman run` arguments for
 * executing project verification checks on a clean git-less checkout copy.
 */
export const buildCheckContainerArgs = (spec: CheckContainerSpec): BuildCheckContainerResult => {
  const errors: string[] = [];
  const image = spec.image.trim();
  if (image === "" || /\s/.test(image)) {
    errors.push(`invalid check container image "${spec.image}"`);
  }
  if (spec.command.trim() === "") {
    errors.push("check command must be non-empty");
  }
  if (spec.workspaceHostDir.trim() === "") {
    errors.push("workspaceHostDir must be non-empty");
  }
  if (!isPositiveNumber(spec.timeoutMs)) {
    errors.push("timeoutMs must be a positive number");
  }
  if (!CONTAINER_NAME_PATTERN.test(spec.containerName)) {
    errors.push(`invalid containerName "${spec.containerName}"`);
  }

  const containerWorkdir = spec.containerWorkdir ?? "/workspace";
  if (!containerWorkdir.startsWith("/") || containerWorkdir.split("/").includes("..")) {
    errors.push(`invalid containerWorkdir "${containerWorkdir}"`);
  }

  const resources = spec.resources ?? DEFAULT_CONTAINER_RESOURCES;
  if (!isPositiveNumber(resources.cpus) || !isPositiveInteger(resources.pidsLimit) || resources.memory.trim() === "") {
    errors.push("invalid container resource limits");
  }

  const envCheck = validateCheckContainerEnv(spec.env);
  if (!envCheck.ok) {
    errors.push(...envCheck.violations);
  }

  if (errors.length > 0) return { ok: false, errors };

  const network = spec.network ?? "none";
  const mountSuffix = spec.selinuxLabel ? ":z" : "";
  const args: string[] = [
    "run",
    "--rm",
    "--name",
    spec.containerName,
    "--init",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    resources.memory,
    "--cpus",
    String(resources.cpus),
    "--pids-limit",
    String(resources.pidsLimit),
  ];

  if (network === "none") {
    args.push("--network", "none");
  }

  if (spec.runtime === "podman") {
    args.push("--userns=keep-id");
  }

  if (spec.user !== undefined && spec.user.trim() !== "") {
    args.push("--user", spec.user.trim());
  }

  args.push(
    "-v",
    `${spec.workspaceHostDir}:${containerWorkdir}${mountSuffix}`,
    "-w",
    containerWorkdir,
    "-e",
    `GIT_CEILING_DIRECTORIES=${parentPosixDir(containerWorkdir)}`,
    "-e",
    "HOME=/tmp",
  );

  if (spec.env !== undefined) {
    for (const [key, value] of Object.entries(spec.env)) {
      args.push("-e", `${key}=${value}`);
    }
  }

  // The published sandbox images start with `sleep infinity`, which would swallow a trailing `sh -c …`.
  args.push("--entrypoint", "sh", image, "-c", spec.command);
  return { ok: true, runtime: spec.runtime, containerName: spec.containerName, args };
};
