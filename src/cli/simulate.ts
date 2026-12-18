/**
 * `simulate` CLI subcommand: executes end-to-end delivery scenarios against
 * real temporary git repositories with scripted harnesses, in-memory tracker
 * doubles, zero secrets, and zero model spend.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadRunnerConfig } from "../adapters/config-loader.ts";
import { dummyHostEnvForConfig, runImplementScenario, type KeptScenarioRun } from "../adapters/simulated-factory.ts";
import { allProviderCredentialNames } from "../core/credential-guard.ts";
import { checkSandboxEnvFile } from "../core/env-guard.ts";
import {
  IMPLEMENT_SCENARIOS,
  implementScenarioPlan,
  parseImplementScenario,
  renderImplementSummary,
  type ImplementScenario,
} from "../core/implement-scenarios.ts";
import { sanitise, secretValuesFrom } from "../core/redaction.ts";
import type { CliResult } from "./index.ts";

export interface SimulateCliOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly writeStepSummary?: (markdown: string) => void;
}

interface ParsedSimulateArgs {
  readonly configPath?: string;
  readonly scenarioRaw?: string;
  readonly list: boolean;
  readonly keep: boolean;
  readonly json: boolean;
}

const takeFlagValue = (args: readonly string[], index: number, flag: string): string => {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Flag ${flag} requires a value.`);
  }
  return value;
};

const parseSimulateArgs = (args: readonly string[]): ParsedSimulateArgs => {
  let configPath: string | undefined;
  let scenarioRaw: string | undefined;
  let list = false;
  let keep = false;
  let json = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--list") {
      list = true;
    } else if (arg === "--keep") {
      keep = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--config") {
      configPath = takeFlagValue(args, i, "--config");
      i += 1;
    } else if (arg === "--scenario") {
      scenarioRaw = takeFlagValue(args, i, "--scenario");
      i += 1;
    } else {
      throw new Error(`Unknown simulate option "${arg}".`);
    }
  }

  return {
    ...(configPath !== undefined ? { configPath } : {}),
    ...(scenarioRaw !== undefined ? { scenarioRaw } : {}),
    list,
    keep,
    json,
  };
};

const formatScenarioJson = (run: KeptScenarioRun) => ({
  scenario: run.scenario,
  description: run.plan.description,
  matched: run.check.matched,
  mismatches: run.check.mismatches,
  steps: run.steps.map((step) => ({
    label: step.label,
    outcome: step.result.outcome,
    ...(step.result.outcome === "refused" ? { stage: step.result.stage, reasons: step.result.reasons } : {}),
    ...(step.result.outcome === "blocked"
      ? {
          reasons: step.result.reasons.map((r) => r.code),
          head: step.result.head,
          ...(step.result.recoveryRef !== undefined ? { recoveryRef: step.result.recoveryRef } : {}),
        }
      : {}),
    ...(step.result.outcome === "approved"
      ? {
          branch: step.result.branch,
          head: step.result.head,
          resumed: step.result.resumed,
          resumedFromCheckpoint: step.result.resumedFromCheckpoint,
          fixCyclesRun: step.result.fixCyclesRun,
          approvedRound: step.result.approval.approvedRound,
        }
      : {}),
    ...(step.result.outcome === "ready-for-review"
      ? {
          branch: step.result.branch,
          head: step.result.head,
          resumed: step.result.resumed,
          resumedFromCheckpoint: step.result.resumedFromCheckpoint,
        }
      : {}),
  })),
  observed: run.observed,
  keptAt: run.keptAt,
});

export const runSimulateCommand = async (
  args: readonly string[],
  options: SimulateCliOptions = {},
): Promise<CliResult> => {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const hostSecrets = secretValuesFrom(env);

  let parsed: ParsedSimulateArgs;
  try {
    parsed = parseSimulateArgs(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, stdout: "", stderr: `${sanitise(message, hostSecrets, 500)}\n` };
  }

  if (parsed.list) {
    const items = IMPLEMENT_SCENARIOS.map((name) => ({
      name,
      description: implementScenarioPlan(name).description,
    }));
    if (parsed.json) {
      return { exitCode: 0, stdout: `${JSON.stringify({ scenarios: items }, null, 2)}\n`, stderr: "" };
    }
    const lines = [
      "Available simulation scenarios:",
      "",
      ...items.map((item) => `- ${item.name}: ${item.description}`),
      "",
    ];
    return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
  }

  const loadedConfig = loadRunnerConfig({
    rootDir: cwd,
    allowMissingDefaults: parsed.configPath === undefined,
    ...(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {}),
  });
  if (!loadedConfig.ok) {
    const lines = loadedConfig.issues.map((item) => `[${item.code}] ${item.path || "<root>"}: ${item.message}`);
    return { exitCode: 1, stdout: "", stderr: `${lines.join("\n")}\n` };
  }
  const { config } = loadedConfig;

  // Enforce zero-secrets invariant: simulation refuses to run if real provider credentials are set.
  const startupProblems: string[] = [];
  const presentRealCreds = allProviderCredentialNames(config.registry).filter((name) => env[name] !== undefined);
  if (presentRealCreds.length > 0) {
    startupProblems.push(
      `Unset ${presentRealCreds.join(", ")}: simulate mode must run with zero real provider credentials.`,
    );
  }
  const envFilePath = join(cwd, ".sandcastle", ".env");
  const sandboxEnvFile = existsSync(envFilePath) ? readFileSync(envFilePath, "utf8") : undefined;
  startupProblems.push(...checkSandboxEnvFile(sandboxEnvFile, config.registry));

  if (startupProblems.length > 0) {
    const safeProblems = startupProblems.map((p) => sanitise(p, hostSecrets, 500));
    if (parsed.json) {
      return {
        exitCode: 1,
        stdout: `${JSON.stringify({ ok: false, stage: "startup", problems: safeProblems }, null, 2)}\n`,
        stderr: "",
      };
    }
    return { exitCode: 1, stdout: "", stderr: `${safeProblems.join("\n")}\n` };
  }

  let scenariosToRun: readonly ImplementScenario[];
  if (parsed.scenarioRaw?.trim() === "all") {
    scenariosToRun = IMPLEMENT_SCENARIOS;
  } else {
    try {
      scenariosToRun = [parseImplementScenario(parsed.scenarioRaw)];
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { exitCode: 1, stdout: "", stderr: `${message}\n` };
    }
  }

  const dummySecrets = Object.values(dummyHostEnvForConfig(config));
  const redactList = [...hostSecrets, ...dummySecrets];
  const runs: KeptScenarioRun[] = [];

  for (const scenario of scenariosToRun) {
    const played = await runImplementScenario({
      scenario,
      keep: parsed.keep,
      config,
    });
    runs.push(played);
  }

  const allMatched = runs.every((run) => run.check.matched);
  const exitCode = allMatched ? 0 : 1;

  if (parsed.json) {
    const firstRun = runs[0];
    const payload =
      scenariosToRun.length === 1 && parsed.scenarioRaw?.trim() !== "all" && firstRun !== undefined
        ? formatScenarioJson(firstRun)
        : {
            matched: allMatched,
            scenarios: runs.map(formatScenarioJson),
          };
    return { exitCode, stdout: `${JSON.stringify(payload, null, 2)}\n`, stderr: "" };
  }

  const markdown = runs
    .map((run) =>
      renderImplementSummary({
        scenario: run.scenario,
        plan: run.plan,
        steps: run.steps,
        observed: run.observed,
        check: run.check,
        keptAt: run.keptAt,
        secrets: redactList,
      }),
    )
    .join("\n---\n\n");

  if (options.writeStepSummary !== undefined) {
    options.writeStepSummary(markdown);
  } else {
    const summaryPath = env.GITHUB_STEP_SUMMARY;
    if (summaryPath !== undefined && summaryPath !== "") {
      appendFileSync(summaryPath, markdown);
    }
  }

  return { exitCode, stdout: markdown, stderr: "" };
};
