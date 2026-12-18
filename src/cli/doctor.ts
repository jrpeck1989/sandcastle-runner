/**
 * `doctor` CLI subcommand.
 *
 * Audits a repository across configuration, check commands, credential hygiene,
 * GitHub Actions workflow safety, default-branch protection, and container
 * runtime/image sanity before permitting live automated writes.
 */
import {
  auditRepository,
  type BranchProtectionChecker,
  type ContainerRuntimeChecker,
} from "../adapters/doctor-repo.ts";
import {
  formatDoctorJson,
  formatDoctorReport,
  type DoctorProfile,
} from "../core/doctor.ts";
import { sanitise, secretValuesFrom } from "../core/redaction.ts";
import type { CliResult } from "./index.ts";

export interface DoctorCliOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: typeof fetch;
  readonly checkBranchProtection?: BranchProtectionChecker;
  readonly checkRuntime?: ContainerRuntimeChecker;
}

interface ParsedDoctorArgs {
  readonly configPath?: string;
  readonly repo?: string;
  readonly profile?: DoctorProfile;
  readonly offline: boolean;
  readonly strict: boolean;
  readonly json: boolean;
}

const takeFlagValue = (args: readonly string[], index: number, flag: string): string => {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Flag ${flag} requires a value.`);
  }
  return value;
};

const parseDoctorArgs = (args: readonly string[]): ParsedDoctorArgs => {
  let configPath: string | undefined;
  let repo: string | undefined;
  let profile: DoctorProfile | undefined;
  let offline = false;
  let strict = false;
  let json = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--offline") {
      offline = true;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--config") {
      configPath = takeFlagValue(args, i, "--config");
      i += 1;
    } else if (arg === "--repo") {
      repo = takeFlagValue(args, i, "--repo");
      i += 1;
    } else if (arg === "--profile") {
      const value = takeFlagValue(args, i, "--profile");
      if (value !== "ci" && value !== "local") {
        throw new Error(`--profile must be "ci" or "local", got "${value}".`);
      }
      profile = value;
      i += 1;
    } else {
      throw new Error(`Unknown doctor option "${arg}".`);
    }
  }

  return {
    ...(configPath !== undefined ? { configPath } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(profile !== undefined ? { profile } : {}),
    offline,
    strict,
    json,
  };
};

export const runDoctorCommand = async (args: readonly string[], options: DoctorCliOptions = {}): Promise<CliResult> => {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;

  try {
    const parsed = parseDoctorArgs(args);
    const report = await auditRepository({
      rootDir: cwd,
      env,
      offline: parsed.offline,
      ...(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {}),
      ...(parsed.repo !== undefined ? { repo: parsed.repo } : {}),
      ...(parsed.profile !== undefined ? { profile: parsed.profile } : {}),
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      ...(options.checkBranchProtection !== undefined ? { checkBranchProtection: options.checkBranchProtection } : {}),
      ...(options.checkRuntime !== undefined ? { checkRuntime: options.checkRuntime } : {}),
    });

    const passed = report.ok && (!parsed.strict || report.summary.warn === 0);
    const stdout = parsed.json ? formatDoctorJson(report, [], env) : formatDoctorReport(report, [], env);
    return {
      exitCode: passed ? 0 : 1,
      stdout,
      stderr: "",
    };
  } catch (error: unknown) {
    const raw = error instanceof Error ? error.message : String(error);
    const safe = sanitise(raw, secretValuesFrom(env), raw.length + 100);
    return { exitCode: 1, stdout: "", stderr: `${safe}\n` };
  }
};
