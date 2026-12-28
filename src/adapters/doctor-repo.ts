/**
 * Repository filesystem and external-check adapter for `sandcastle-runner doctor`.
 *
 * Collects configuration, `.sandcastle/.env`, the root and `.sandcastle/`
 * `.gitignore` files, GitHub Actions workflows, optional project Dockerfile,
 * remote GitHub branch protection, and container runtime availability, then
 * delegates all safety decisions to pure `runDoctorAudit()`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  CONFIG_FILENAMES,
  FORBIDDEN_CONFIG_DIRECTORIES,
  type ContainerRuntime,
} from "../core/config-schema.ts";
import {
  runDoctorAudit,
  type BranchProtectionSnapshot,
  type DoctorProfile,
  type DoctorReport,
  type DockerfileInput,
} from "../core/doctor.ts";
import { parseRepositorySlug } from "../core/queue-preview.ts";
import type { WorkflowFileInput } from "../core/workflow-audit.ts";
import { loadRunnerConfig } from "./config-loader.ts";
import { checkRuntimeAvailable } from "./container-runtime.ts";
import { readGitHubBranchProtection } from "./github-branch-protection.ts";
import { createGitHubReadOnlyTransport } from "./github-http.ts";

export type BranchProtectionChecker = (params: {
  readonly repo: string;
  readonly token: string;
}) => Promise<BranchProtectionSnapshot>;

export type ContainerRuntimeChecker = (runtime: ContainerRuntime) => Promise<boolean>;

export interface AuditRepositoryOptions {
  readonly rootDir: string;
  readonly configPath?: string;
  readonly repo?: string;
  readonly profile?: DoctorProfile;
  readonly offline?: boolean;
  /** Runner branch prefix, if you override `QueuePolicy.branchPrefix`. */
  readonly branchPrefix?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: typeof fetch;
  readonly checkBranchProtection?: BranchProtectionChecker;
  readonly checkRuntime?: ContainerRuntimeChecker;
}

const readFileIfExists = (filePath: string): string | undefined => {
  if (!existsSync(filePath)) return undefined;
  try {
    if (!statSync(filePath).isFile()) return undefined;
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
};

const findForbiddenConfigFiles = (rootDir: string): string[] => {
  const found: string[] = [];
  for (const dir of FORBIDDEN_CONFIG_DIRECTORIES) {
    for (const filename of CONFIG_FILENAMES) {
      const candidate = resolve(rootDir, dir, filename);
      if (existsSync(candidate)) {
        found.push(`${dir}/${filename}`);
      }
    }
  }
  return found.sort();
};

const readWorkflowFiles = (rootDir: string): WorkflowFileInput[] => {
  const workflowsDir = resolve(rootDir, ".github", "workflows");
  if (!existsSync(workflowsDir)) return [];
  try {
    if (!statSync(workflowsDir).isDirectory()) return [];
  } catch {
    return [];
  }

  const files: WorkflowFileInput[] = [];
  for (const entry of readdirSync(workflowsDir).sort()) {
    if (!entry.endsWith(".yml") && !entry.endsWith(".yaml")) continue;
    const fullPath = join(workflowsDir, entry);
    try {
      if (!statSync(fullPath).isFile()) continue;
      files.push({
        path: relative(rootDir, fullPath).replace(/\\/g, "/"),
        content: readFileSync(fullPath, "utf8"),
      });
    } catch {
      // Unreadable file will not be silently ignored; skip non-files safely.
    }
  }
  return files;
};

const readProjectDockerfile = (rootDir: string): DockerfileInput | undefined => {
  const relPath = ".sandcastle/Dockerfile";
  const content = readFileIfExists(resolve(rootDir, relPath));
  if (content === undefined) return undefined;
  return { path: relPath, content };
};

const resolveBranchProtection = async (params: {
  readonly profile: DoctorProfile;
  readonly offline: boolean;
  readonly trackerType: string | undefined;
  readonly repoInput: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetchFn: typeof fetch | undefined;
  readonly checkBranchProtection: BranchProtectionChecker | undefined;
}): Promise<BranchProtectionSnapshot> => {
  if (params.offline) {
    return { kind: "skipped-offline" };
  }

  const token = (params.env.GITHUB_TOKEN ?? params.env.GH_TOKEN ?? "").trim();
  const rawRepo = (params.repoInput ?? params.env.GITHUB_REPOSITORY ?? "").trim();

  if (params.checkBranchProtection !== undefined) {
    const repo = rawRepo === "" ? "injected/repo" : parseRepositorySlug(rawRepo);
    return params.checkBranchProtection({ repo, token });
  }

  if (params.trackerType === "local-markdown" && params.profile === "local" && rawRepo === "") {
    return { kind: "skipped-local", reason: 'tracker is configured as "local-markdown".' };
  }

  if (token === "") {
    if (params.profile === "local" && params.repoInput === undefined) {
      return { kind: "skipped-local", reason: "GITHUB_TOKEN / GH_TOKEN is not set in local profile." };
    }
    return {
      kind: "missing-token",
      reason: "GITHUB_TOKEN or GH_TOKEN is not set, so default-branch protection cannot be verified.",
    };
  }

  if (rawRepo === "") {
    if (params.profile === "local") {
      return { kind: "skipped-local", reason: "repository slug (--repo or GITHUB_REPOSITORY) is not set in local profile." };
    }
    return {
      kind: "missing-token",
      reason: "repository slug (--repo or GITHUB_REPOSITORY) is not set.",
    };
  }

  const repo = parseRepositorySlug(rawRepo);
  const get = createGitHubReadOnlyTransport(token, params.fetchFn);
  return readGitHubBranchProtection({ repo, get });
};

/** Audits a repository on disk and returns a structured `DoctorReport`. */
export const auditRepository = async (options: AuditRepositoryOptions): Promise<DoctorReport> => {
  const rootDir = resolve(options.rootDir);
  const env = options.env ?? process.env;
  const profile: DoctorProfile = options.profile ?? (env.GITHUB_ACTIONS === "true" ? "ci" : "local");
  const offline = options.offline === true;

  const forbiddenConfigFiles = findForbiddenConfigFiles(rootDir);
  const configLoadResult = loadRunnerConfig({
    rootDir,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  });

  const rawConfigText =
    configLoadResult.sourcePath !== undefined ? readFileIfExists(configLoadResult.sourcePath) : undefined;
  const sandboxEnvContent = readFileIfExists(resolve(rootDir, ".sandcastle", ".env"));
  const gitignoreContent = readFileIfExists(resolve(rootDir, ".gitignore"));
  const sandboxGitignoreContent = readFileIfExists(resolve(rootDir, ".sandcastle", ".gitignore"));
  const workflows = readWorkflowFiles(rootDir);
  const dockerfile = readProjectDockerfile(rootDir);

  const trackerType = configLoadResult.ok ? configLoadResult.config.tracker.type : undefined;
  const branchProtection = await resolveBranchProtection({
    profile,
    offline,
    trackerType,
    repoInput: options.repo,
    env,
    fetchFn: options.fetchFn,
    checkBranchProtection: options.checkBranchProtection,
  });

  const runtime: ContainerRuntime = configLoadResult.ok ? configLoadResult.config.container.runtime : "docker";
  let runtimeAvailable: boolean | undefined;
  if (options.checkRuntime !== undefined) {
    runtimeAvailable = await options.checkRuntime(runtime);
  } else if (!offline) {
    runtimeAvailable = await checkRuntimeAvailable(runtime);
  }

  const normalizedConfigResult =
    configLoadResult.sourcePath !== undefined
      ? {
          ...configLoadResult,
          sourcePath: relative(rootDir, configLoadResult.sourcePath).replace(/\\/g, "/"),
        }
      : configLoadResult;

  return runDoctorAudit({
    profile,
    configLoadResult: normalizedConfigResult,
    rawConfigText,
    forbiddenConfigFiles,
    sandboxEnvContent,
    gitignoreContent,
    sandboxGitignoreContent,
    hostEnv: env,
    workflows,
    branchPrefix: options.branchPrefix,
    dockerfile,
    branchProtection,
    runtimeAvailable,
  });
};
