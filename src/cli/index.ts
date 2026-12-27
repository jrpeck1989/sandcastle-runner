#!/usr/bin/env node
/**
 * CLI entrypoint for `sandcastle-runner`.
 * Supports `init`, `doctor`, `validate`, read-only `preview`, `preflight`
 * (simulated & live), and end-to-end `simulate`; additional subcommands (`run`)
 * plug into this dispatcher in subsequent milestones.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadRunnerConfig } from "../adapters/config-loader.ts";
import { runPreflightCommand, type PreflightRunnerBackend } from "../adapters/preflight-runner.ts";
import type { RunMode } from "../core/claim-gate.ts";
import type { ExecutionProfile } from "../core/live-preflight.ts";
import { runDoctorCommand, type DoctorCliOptions } from "./doctor.ts";
import { runInitCommand } from "./init.ts";
import { runPreviewCommand, type PreviewCliOptions } from "./preview.ts";
import { runDeliveryCommand, runPublishCommand, runReportCommand, type RunCliOptions } from "./run.ts";
import { runSimulateCommand } from "./simulate.ts";

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CliRunOptions = PreviewCliOptions & DoctorCliOptions & RunCliOptions;

const USAGE = [
  "sandcastle-runner — reusable multi-harness delivery platform",
  "",
  "Usage:",
  "  sandcastle-runner init [--tracker <github-issues|linear|local-markdown>] [--team-key <key>]",
  "                         [--implement-harness <harness>] [--review-harness <harness>]",
  "                         [--credential-mode <api-key|subscription>]",
  "                         [--check-command <cmd>] [--runtime <docker|podman>] [--image <ref>]",
  "                         [--config <path>] [--workflow-path <path> | --no-workflow]",
  "                         [--runner-repo <owner/name>] [--runner-ref <40-hex-sha>] [--review-app <slug>]",
  "                         [--drain-after-merge]",
  "                         [--dockerfile] [--dockerfile-path <path>] [--base-image <ref>]",
  "                         [--force] [--json]",
  "  sandcastle-runner doctor [--config <path>] [--repo <owner/name>] [--profile <ci|local>]",
  "                           [--offline] [--strict] [--json]",
  "  sandcastle-runner validate [--config <path>]",
  "  sandcastle-runner preview [--config <path>] [--tracker <github-issues|linear|local-markdown>]",
  "                            [--repo <owner/name>] [--team <key>] [--dir <path>]",
  "                            [--issue <id>] [--tickets <id1,id2,...>] [--lightweight-stack] [--json]",
  "                            [--ticket-filter <leaf|child-only>] [--stack-mode <none|branch|github-native>]",
  "                            [--max-stacks <n>] [--max-pulls-per-stack <n>]",
  "                            [--review-app <slug>] [--review-check <name>]",
  "  sandcastle-runner preflight [--mode simulated|live] [--scenario <name>] [--check live|missing-access|unavailable-model]",
  "                              [--runner process|docker|podman] [--profile ci|local] [--config <path>]",
  "                              [--default-branch <branch>] [--allow-unprotected-default-branch]",
  "                              [--confirm <text>] [--require-verified-models] [--json]",
  "  sandcastle-runner simulate [--scenario <name|all>] [--list] [--keep] [--config <path>] [--json]",
  "  sandcastle-runner run [--mode simulated|live] [--ticket <id>] [--repo <owner/name>] [--config <path>]",
  "                        [--base-branch <branch> --base-sha <sha>] [--stop-after-verify] [--stop-after-review] [--json]",
  "  sandcastle-runner run --profile local --ticket <id> [--runtime docker|podman] [--repo <owner/name>]",
  "                        [--config <path>] [--state-dir <path>] [--base-branch <branch> --base-sha <sha>]",
  "                        [--stop-after-verify] [--stop-after-review] [--json]",
  "  sandcastle-runner publish --checkpoint <path> [--repo <owner/name>] [--json]",
  "  sandcastle-runner report --checkpoint <path> [--repo <owner/name>] [--pr <n>] [--check-name <name>] [--json]",
  "  sandcastle-runner --help",
].join("\n");

const flagValue = (args: readonly string[], flag: string): string | undefined => {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  return args[index + 1];
};

export const runCli = async (
  args: readonly string[],
  cwd: string = process.cwd(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<CliResult> => {
  const command = args[0];
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    return { exitCode: 0, stdout: `${USAGE}\n`, stderr: "" };
  }

  if (command === "init") {
    return runInitCommand(args.slice(1), { cwd });
  }

  if (command === "doctor") {
    return runDoctorCommand(args.slice(1), { cwd, env });
  }

  if (command === "validate") {
    const configPath = flagValue(args, "--config");
    const loaded = loadRunnerConfig({
      rootDir: cwd,
      ...(configPath !== undefined ? { configPath } : {}),
    });
    if (!loaded.ok) {
      const lines = loaded.issues.map((issue) => `[${issue.code}] ${issue.path || "<root>"}: ${issue.message}`);
      return { exitCode: 1, stdout: "", stderr: `${lines.join("\n")}\n` };
    }
    return {
      exitCode: 0,
      stdout: `Valid configuration (${loaded.sourcePath ?? "defaults"}).\n`,
      stderr: "",
    };
  }

  if (command === "preview") {
    return runPreviewCommand(args.slice(1), { cwd, env });
  }

  if (command === "simulate") {
    return runSimulateCommand(args.slice(1), { cwd, env });
  }

  if (command === "run") {
    return runDeliveryCommand(args.slice(1), { cwd, env });
  }

  if (command === "publish") {
    return runPublishCommand(args.slice(1), { cwd, env });
  }

  if (command === "report") {
    return runReportCommand(args.slice(1), { cwd, env });
  }

  if (command === "preflight") {
    const rawMode = flagValue(args, "--mode") ?? "simulated";
    if (rawMode !== "simulated" && rawMode !== "live") {
      return { exitCode: 1, stdout: "", stderr: `Invalid --mode "${rawMode}". Use "simulated" or "live".\n` };
    }
    const mode: RunMode = rawMode;

    const rawRunner = flagValue(args, "--runner");
    if (rawRunner !== undefined && rawRunner !== "process" && rawRunner !== "docker" && rawRunner !== "podman") {
      return { exitCode: 1, stdout: "", stderr: `Invalid --runner "${rawRunner}". Use "process", "docker", or "podman".\n` };
    }
    const runnerBackend: PreflightRunnerBackend | undefined = rawRunner;

    const rawProfile = flagValue(args, "--profile");
    if (rawProfile !== undefined && rawProfile !== "ci" && rawProfile !== "local") {
      return { exitCode: 1, stdout: "", stderr: `Invalid --profile "${rawProfile}". Use "ci" or "local".\n` };
    }
    const profile: ExecutionProfile | undefined = rawProfile;

    const configPath = flagValue(args, "--config");
    const scenario = flagValue(args, "--scenario");
    const check = flagValue(args, "--check");
    const defaultBranch = flagValue(args, "--default-branch");
    const allowUnprotectedDefaultBranch = args.includes("--allow-unprotected-default-branch");
    const confirmation = flagValue(args, "--confirm");
    const json = args.includes("--json");
    const requireVerifiedModels = args.includes("--require-verified-models") ? true : undefined;

    const result = await runPreflightCommand({
      cwd,
      env,
      mode,
      ...(runnerBackend !== undefined ? { runnerBackend } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(configPath !== undefined ? { configPath } : {}),
      ...(scenario !== undefined ? { scenario } : {}),
      ...(check !== undefined ? { check } : {}),
      ...(defaultBranch !== undefined ? { defaultBranch } : {}),
      ...(allowUnprotectedDefaultBranch ? { allowUnprotectedDefaultBranch: true } : {}),
      ...(confirmation !== undefined ? { confirmation } : {}),
      ...(requireVerifiedModels !== undefined ? { requireVerifiedModels } : {}),
      json,
    });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  }

  return { exitCode: 1, stdout: "", stderr: `Unknown command "${command}".\n\n${USAGE}\n` };
};

export const runCliAsync = async (args: readonly string[], options: CliRunOptions = {}): Promise<CliResult> => {
  const command = args[0];
  if (command === "init") {
    return runInitCommand(args.slice(1), options);
  }
  if (command === "doctor") {
    return runDoctorCommand(args.slice(1), options);
  }
  if (command === "preview") {
    return runPreviewCommand(args.slice(1), options);
  }
  if (command === "simulate") {
    return runSimulateCommand(args.slice(1), options);
  }
  if (command === "run") {
    return runDeliveryCommand(args.slice(1), options);
  }
  if (command === "publish") {
    return runPublishCommand(args.slice(1), options);
  }
  if (command === "report") {
    return runReportCommand(args.slice(1), options);
  }
  return runCli(args, options.cwd, options.env);
};

// npm installs `bin` entries as symlinks, and Node resolves the symlink for
// import.meta.url but not for process.argv[1], so compare real paths.
const isMainModule = (): boolean => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (isMainModule()) {
  runCliAsync(process.argv.slice(2), {
    onProgress: (line) => {
      process.stderr.write(`${line}\n`);
    },
  }).then(
    (result) => {
      if (result.stdout !== "") process.stdout.write(result.stdout);
      if (result.stderr !== "") process.stderr.write(result.stderr);
      process.exitCode = result.exitCode;
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
