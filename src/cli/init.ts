/**
 * `init` CLI subcommand.
 *
 * Scaffolds a minimal schema-valid `sandcastle-runner.config.json` (outside
 * `.factory/`), an optional commit-SHA-pinned caller workflow, an optional
 * workflow that starts a stack drain after a merge, and an optional
 * project Dockerfile snippet referencing `harness-binaries`. Refuses to
 * overwrite existing files unless `--force` is passed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  CONTAINER_RUNTIMES,
  TRACKER_TYPES,
  type ContainerRuntime,
  type TrackerType,
} from "../core/config-schema.ts";
import {
  CREDENTIAL_MODES,
  HARNESS_IDS,
  isCredentialMode,
  isHarnessId,
  type CredentialMode,
  type HarnessId,
} from "../core/harness-registry.ts";
import {
  buildInitScaffold,
  renderInitSummary,
  type InitScaffoldOptions,
  type WrittenScaffoldFile,
} from "../core/init-scaffold.ts";
import { isRecord } from "../core/primitives.ts";
import type { CliResult } from "./index.ts";

export interface InitCliOptions {
  readonly cwd?: string;
}

interface ParsedInitArgs {
  readonly scaffold: InitScaffoldOptions;
  readonly force: boolean;
  readonly json: boolean;
  readonly detectCheckCommand: boolean;
}

const takeFlagValue = (args: readonly string[], index: number, flag: string): string => {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Flag ${flag} requires a value.`);
  }
  return value;
};

const parseInitArgs = (args: readonly string[]): ParsedInitArgs => {
  let configPath: string | undefined;
  let tracker: TrackerType | undefined;
  let teamKey: string | undefined;
  let ticketsDir: string | undefined;
  let implementHarness: HarnessId | undefined;
  let reviewHarness: HarnessId | undefined;
  let credentialMode: CredentialMode | undefined;
  let checkCommand: string | undefined;
  let runtime: ContainerRuntime | undefined;
  let image: string | undefined;
  let includeWorkflow: boolean | undefined;
  let workflowPath: string | undefined;
  let runnerRepo: string | undefined;
  let runnerRef: string | undefined;
  let reviewApp: string | undefined;
  let drainAfterMerge = false;
  let includeDockerfile = false;
  let dockerfilePath: string | undefined;
  let baseImage: string | undefined;
  let force = false;
  let json = false;
  let detectCheckCommand = true;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--force") {
      force = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--no-workflow") {
      includeWorkflow = false;
    } else if (arg === "--workflow") {
      includeWorkflow = true;
    } else if (arg === "--dockerfile") {
      includeDockerfile = true;
    } else if (arg === "--drain-after-merge") {
      drainAfterMerge = true;
    } else if (arg === "--no-detect") {
      detectCheckCommand = false;
    } else if (arg === "--config") {
      configPath = takeFlagValue(args, i, "--config");
      i += 1;
    } else if (arg === "--tracker") {
      const value = takeFlagValue(args, i, "--tracker");
      if (!(TRACKER_TYPES as readonly string[]).includes(value)) {
        throw new Error(`--tracker must be one of: ${TRACKER_TYPES.join(", ")}.`);
      }
      tracker = value as TrackerType;
      i += 1;
    } else if (arg === "--team-key") {
      teamKey = takeFlagValue(args, i, "--team-key");
      i += 1;
    } else if (arg === "--tickets-dir") {
      ticketsDir = takeFlagValue(args, i, "--tickets-dir");
      i += 1;
    } else if (arg === "--implement-harness" || arg === "--harness") {
      const value = takeFlagValue(args, i, arg);
      if (!isHarnessId(value)) {
        throw new Error(`${arg} must be one of: ${HARNESS_IDS.join(", ")}.`);
      }
      implementHarness = value;
      i += 1;
    } else if (arg === "--review-harness") {
      const value = takeFlagValue(args, i, "--review-harness");
      if (!isHarnessId(value)) {
        throw new Error(`--review-harness must be one of: ${HARNESS_IDS.join(", ")}.`);
      }
      reviewHarness = value;
      i += 1;
    } else if (arg === "--credential-mode") {
      const value = takeFlagValue(args, i, "--credential-mode");
      if (!isCredentialMode(value)) {
        throw new Error(`--credential-mode must be one of: ${CREDENTIAL_MODES.join(", ")}.`);
      }
      credentialMode = value;
      i += 1;
    } else if (arg === "--check-command" || arg === "--check") {
      checkCommand = takeFlagValue(args, i, arg);
      detectCheckCommand = false;
      i += 1;
    } else if (arg === "--runtime") {
      const value = takeFlagValue(args, i, "--runtime");
      if (!(CONTAINER_RUNTIMES as readonly string[]).includes(value)) {
        throw new Error(`--runtime must be one of: ${CONTAINER_RUNTIMES.join(", ")}.`);
      }
      runtime = value as ContainerRuntime;
      i += 1;
    } else if (arg === "--image") {
      image = takeFlagValue(args, i, "--image");
      i += 1;
    } else if (arg === "--workflow-path") {
      workflowPath = takeFlagValue(args, i, "--workflow-path");
      includeWorkflow = true;
      i += 1;
    } else if (arg === "--runner-repo") {
      runnerRepo = takeFlagValue(args, i, "--runner-repo");
      i += 1;
    } else if (arg === "--runner-ref" || arg === "--runner-sha") {
      runnerRef = takeFlagValue(args, i, arg);
      i += 1;
    } else if (arg === "--review-app") {
      reviewApp = takeFlagValue(args, i, "--review-app");
      i += 1;
    } else if (arg === "--dockerfile-path") {
      dockerfilePath = takeFlagValue(args, i, "--dockerfile-path");
      includeDockerfile = true;
      i += 1;
    } else if (arg === "--base-image") {
      baseImage = takeFlagValue(args, i, "--base-image");
      includeDockerfile = true;
      i += 1;
    } else {
      throw new Error(`Unknown init option "${arg}".`);
    }
  }

  return {
    scaffold: {
      ...(configPath !== undefined ? { configPath } : {}),
      ...(tracker !== undefined ? { tracker } : {}),
      ...(teamKey !== undefined ? { teamKey } : {}),
      ...(ticketsDir !== undefined ? { ticketsDir } : {}),
      ...(implementHarness !== undefined ? { implementHarness } : {}),
      ...(reviewHarness !== undefined ? { reviewHarness } : {}),
      ...(credentialMode !== undefined ? { credentialMode } : {}),
      ...(checkCommand !== undefined ? { checkCommand } : {}),
      ...(runtime !== undefined ? { runtime } : {}),
      ...(image !== undefined ? { image } : {}),
      ...(includeWorkflow !== undefined ? { includeWorkflow } : {}),
      ...(workflowPath !== undefined ? { workflowPath } : {}),
      ...(runnerRepo !== undefined ? { runnerRepo } : {}),
      ...(runnerRef !== undefined ? { runnerRef } : {}),
      ...(reviewApp !== undefined ? { reviewApp } : {}),
      ...(drainAfterMerge ? { drainAfterMerge } : {}),
      ...(includeDockerfile ? { includeDockerfile } : {}),
      ...(dockerfilePath !== undefined ? { dockerfilePath } : {}),
      ...(baseImage !== undefined ? { baseImage } : {}),
    },
    force,
    json,
    detectCheckCommand,
  };
};

/** Best-effort language-agnostic detection of an existing project's check command. */
const detectProjectCheckCommand = (rootDir: string): string | undefined => {
  const pkgPath = resolve(rootDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (isRecord(parsed) && isRecord(parsed.scripts)) {
        if (typeof parsed.scripts.check === "string" && parsed.scripts.check.trim() !== "") return "npm run check";
        if (typeof parsed.scripts.test === "string" && parsed.scripts.test.trim() !== "") return "npm test";
      }
    } catch {
      // Ignore invalid package.json and continue fallback detection.
    }
  }
  if (existsSync(resolve(rootDir, "go.mod"))) return "go test ./...";
  if (existsSync(resolve(rootDir, "pyproject.toml")) || existsSync(resolve(rootDir, "pytest.ini"))) return "pytest";
  if (existsSync(resolve(rootDir, "Cargo.toml"))) return "cargo test";
  if (existsSync(resolve(rootDir, "Makefile"))) return "make test";
  return undefined;
};

export const runInitCommand = (args: readonly string[], options: InitCliOptions = {}): CliResult => {
  const cwd = resolve(options.cwd ?? process.cwd());

  try {
    const parsed = parseInitArgs(args);
    const detectedCheck =
      parsed.detectCheckCommand && parsed.scaffold.checkCommand === undefined ? detectProjectCheckCommand(cwd) : undefined;

    const scaffold = buildInitScaffold({
      ...parsed.scaffold,
      ...(detectedCheck !== undefined ? { checkCommand: detectedCheck } : {}),
    });

    if (!scaffold.ok) {
      if (parsed.json) {
        return {
          exitCode: 1,
          stdout: `${JSON.stringify({ ok: false, errors: scaffold.errors }, null, 2)}\n`,
          stderr: "",
        };
      }
      return {
        exitCode: 1,
        stdout: "",
        stderr: `${scaffold.errors.map((err) => `Error: ${err}`).join("\n")}\n`,
      };
    }

    // Check all target paths atomically before writing any file.
    const existingFiles: string[] = [];
    for (const file of scaffold.files) {
      const targetPath = resolve(cwd, file.path);
      if (existsSync(targetPath)) {
        existingFiles.push(file.path);
      }
    }

    if (existingFiles.length > 0 && !parsed.force) {
      const message = `Refusing to overwrite existing file(s): ${existingFiles.join(", ")}. Re-run with --force to overwrite.`;
      if (parsed.json) {
        return {
          exitCode: 1,
          stdout: `${JSON.stringify({ ok: false, existingFiles, errors: [message] }, null, 2)}\n`,
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: `${message}\n` };
    }

    const written: WrittenScaffoldFile[] = [];
    for (const file of scaffold.files) {
      const targetPath = resolve(cwd, file.path);
      const existed = existsSync(targetPath);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, file.content, "utf8");
      written.push({
        path: file.path,
        kind: file.kind,
        action: existed ? "overwritten" : "created",
      });
    }

    if (parsed.json) {
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({ ok: true, files: written, notes: scaffold.notes }, null, 2)}\n`,
        stderr: "",
      };
    }

    return {
      exitCode: 0,
      stdout: renderInitSummary(written, scaffold.notes),
      stderr: "",
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, stdout: "", stderr: `${message}\n` };
  }
};
