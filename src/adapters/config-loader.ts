import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  CONFIG_FILENAMES,
  CONFIG_SCHEMA_VERSION,
  parseRunnerConfig,
  validateConfigPath,
  type ConfigIssue,
  type ResolvedRunnerConfig,
} from "../core/config-schema.ts";
import { getDefaultRegistry, type HarnessRegistry } from "../core/harness-registry.ts";

export interface LoadRunnerConfigOptions {
  readonly rootDir: string;
  readonly configPath?: string;
  readonly allowMissingDefaults?: boolean;
  readonly baseRegistry?: HarnessRegistry;
}

export type LoadRunnerConfigResult =
  | { readonly ok: true; readonly config: ResolvedRunnerConfig; readonly sourcePath?: string }
  | { readonly ok: false; readonly issues: readonly ConfigIssue[]; readonly sourcePath?: string };

/** A symlink inside the repository must not lead to a file outside it. */
const symlinkEscape = (targetPath: string, rootDir: string): ConfigIssue | undefined => {
  const check = validateConfigPath(realpathSync(targetPath), realpathSync(rootDir));
  return check.ok ? undefined : check.issue;
};

/** Discovers, reads, and validates project configuration from disk. */
export const loadRunnerConfig = (options: LoadRunnerConfigOptions): LoadRunnerConfigResult => {
  const rootDir = resolve(options.rootDir);
  const baseRegistry = options.baseRegistry ?? getDefaultRegistry();
  let targetPath: string | undefined;

  if (options.configPath !== undefined) {
    targetPath = resolve(rootDir, options.configPath);
    const pathCheck = validateConfigPath(targetPath, rootDir);
    if (!pathCheck.ok) {
      return { ok: false, issues: [pathCheck.issue], sourcePath: targetPath };
    }
    if (!existsSync(targetPath)) {
      return {
        ok: false,
        issues: [{ code: "CONFIG_NOT_FOUND", path: "configPath", message: `Configuration file not found at "${targetPath}".` }],
        sourcePath: targetPath,
      };
    }
  } else {
    const found = CONFIG_FILENAMES.map((name) => resolve(rootDir, name)).filter((candidate) => existsSync(candidate));
    if (found.length > 1) {
      return {
        ok: false,
        issues: [
          {
            code: "CONFIG_AMBIGUOUS_FILES",
            path: "",
            message: `Multiple runner config files found (${found.join(", ")}). Keep only one of: ${CONFIG_FILENAMES.join(", ")}.`,
          },
        ],
      };
    }
    targetPath = found[0];
  }

  if (targetPath !== undefined) {
    const escape = symlinkEscape(targetPath, rootDir);
    if (escape !== undefined) return { ok: false, issues: [escape], sourcePath: targetPath };
  }

  if (targetPath === undefined) {
    if (options.allowMissingDefaults === true) {
      const defaults = parseRunnerConfig({ schemaVersion: CONFIG_SCHEMA_VERSION }, baseRegistry);
      if (!defaults.ok) return { ok: false, issues: defaults.issues };
      return { ok: true, config: defaults.config };
    }
    return {
      ok: false,
      issues: [
        {
          code: "CONFIG_NOT_FOUND",
          path: "",
          message: `No configuration file found in "${rootDir}". Create ${CONFIG_FILENAMES[0]} or ${CONFIG_FILENAMES[1]}.`,
        },
      ],
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(targetPath, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      issues: [{ code: "CONFIG_PARSE_ERROR", path: "", message: `Failed to parse "${targetPath}" as JSON: ${detail}` }],
      sourcePath: targetPath,
    };
  }

  const parsed = parseRunnerConfig(raw, baseRegistry);
  if (!parsed.ok) {
    return { ok: false, issues: parsed.issues, sourcePath: targetPath };
  }
  return { ok: true, config: parsed.config, sourcePath: targetPath };
};
