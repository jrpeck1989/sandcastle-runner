#!/usr/bin/env node
/**
 * CLI entrypoint scaffold for `sandcastle-runner`.
 * Subcommands (`init`, `doctor`, `preview`, `simulate`, `preflight`, `run`)
 * plug into this dispatcher in subsequent milestones.
 */
import { pathToFileURL } from "node:url";
import { loadRunnerConfig } from "../adapters/config-loader.ts";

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
  "  sandcastle-runner --help",
].join("\n");

export const runCli = (args: readonly string[], cwd: string = process.cwd()): CliResult => {
  const command = args[0];
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    return { exitCode: 0, stdout: `${USAGE}\n`, stderr: "" };
  }
  if (command === "validate") {
    const configFlagIndex = args.indexOf("--config");
    const configPath = configFlagIndex >= 0 ? args[configFlagIndex + 1] : undefined;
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
  return { exitCode: 1, stdout: "", stderr: `Unknown command "${command}".\n\n${USAGE}\n` };
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = runCli(process.argv.slice(2));
  if (result.stdout !== "") process.stdout.write(result.stdout);
  if (result.stderr !== "") process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
