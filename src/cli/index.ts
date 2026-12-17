#!/usr/bin/env node
/**
 * CLI entrypoint for `sandcastle-runner`.
 * Supports `validate` and `preflight` (simulated & live); additional
 * subcommands (`init`, `doctor`, `preview`, `simulate`, `run`) plug into this
 * dispatcher in subsequent milestones.
 */
import { pathToFileURL } from "node:url";
import { loadRunnerConfig } from "../adapters/config-loader.ts";
import { runPreflightCommand, type PreflightRunnerBackend } from "../adapters/preflight-runner.ts";
import type { RunMode } from "../core/claim-gate.ts";
import type { ExecutionProfile } from "../core/live-preflight.ts";

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const USAGE = [
  "sandcastle-runner — reusable multi-harness delivery platform",
  "",
  "Usage:",
  "  sandcastle-runner validate [--config <path>]",
  "  sandcastle-runner preflight [--mode simulated|live] [--scenario <name>] [--check live|missing-access|unavailable-model] [--runner process|docker|podman] [--profile ci|local] [--config <path>] [--confirm <text>] [--require-verified-models] [--json]",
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
      ...(confirmation !== undefined ? { confirmation } : {}),
      ...(requireVerifiedModels !== undefined ? { requireVerifiedModels } : {}),
      json,
    });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  }

  return { exitCode: 1, stdout: "", stderr: `Unknown command "${command}".\n\n${USAGE}\n` };
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).then(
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
