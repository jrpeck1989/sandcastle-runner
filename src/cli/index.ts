#!/usr/bin/env node
/**
 * CLI entrypoint for `sandcastle-runner`.
 * Supports `validate` and read-only `preview`; additional subcommands
 * (`init`, `doctor`, `simulate`, `preflight`, `run`) plug into this dispatcher.
 */
import { pathToFileURL } from "node:url";
import { loadRunnerConfig } from "../adapters/config-loader.ts";
import { runPreviewCommand, type PreviewCliOptions } from "./preview.ts";

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CliRunOptions = PreviewCliOptions;

const USAGE = [
  "sandcastle-runner — reusable multi-harness delivery platform",
  "",
  "Usage:",
  "  sandcastle-runner validate [--config <path>]",
  "  sandcastle-runner preview [--config <path>] [--tracker <github-issues|linear|local-markdown>]",
  "                            [--repo <owner/name>] [--team <key>] [--dir <path>]",
  "                            [--issue <id>] [--tickets <id1,id2,...>] [--lightweight-stack] [--json]",
  "                            [--ticket-filter <leaf|child-only>] [--stack-mode <none|branch|github-native>]",
  "                            [--max-stacks <n>] [--max-pulls-per-stack <n>]",
  "                            [--review-app <slug>] [--review-check <name>]",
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

export const runCliAsync = async (args: readonly string[], options: CliRunOptions = {}): Promise<CliResult> => {
  const command = args[0];
  if (command === "preview") {
    return runPreviewCommand(args.slice(1), options);
  }
  return Promise.resolve(runCli(args, options.cwd));
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCliAsync(process.argv.slice(2))
    .then((result) => {
      if (result.stdout !== "") process.stdout.write(result.stdout);
      if (result.stderr !== "") process.stderr.write(result.stderr);
      process.exitCode = result.exitCode;
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
