/**
 * High-level preflight command orchestrator backing the `preflight` CLI
 * subcommand in both simulated and live modes.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  allowsUnprotectedDefaultBranchInCi,
  formatUnprotectedBranchWarning,
} from "../core/action-stages.ts";
import type { RunMode } from "../core/claim-gate.ts";
import type { ContainerRuntime, ResolvedRunnerConfig } from "../core/config-schema.ts";
import { allProviderCredentialNames } from "../core/credential-guard.ts";
import { checkSandboxEnvFile } from "../core/env-guard.ts";
import {
  lookupModelVerification,
  sameUnderlyingModel,
  type HarnessId,
  type ResolvedRoleAssignment,
  type Role,
} from "../core/harness-registry.ts";
import {
  DEFAULT_LIVE_CONFIRMATION,
  liveHostEnvForHarnesses,
  liveStartProblems,
  parseLiveCheck,
  withUnavailableModels,
  type ExecutionProfile,
  type LiveCheck,
} from "../core/live-preflight.ts";
import { createLiveProofAuthority, type LivePreflightProof } from "../core/live-proof.ts";
import {
  DEFAULT_PROBE_LIMITS,
  formatPreflightDiagnostics,
  renderPreflightSummary,
  runPreflight,
  type PreflightReport,
} from "../core/preflight.ts";
import {
  evaluatePreflightScenario,
  parsePreflightScenario,
  preflightScenarioPlan,
  simulatedHostEnvForConfig,
} from "../core/preflight-scenarios.ts";
import { sanitise, secretValuesFrom } from "../core/redaction.ts";
import { loadRunnerConfig } from "./config-loader.ts";
import {
  createLiveSandboxProbe,
  createSimulatedProcessProbe,
  createSimulatedSandboxProbe,
} from "./preflight-probes.ts";
import { createSandcastleSandboxRunner } from "./sandcastle-sandbox.ts";

export type PreflightRunnerBackend = "process" | ContainerRuntime;

export interface PreflightCommandOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly mode: RunMode;
  readonly runnerBackend?: PreflightRunnerBackend;
  readonly profile?: ExecutionProfile;
  readonly scenario?: string;
  readonly check?: string;
  readonly configPath?: string;
  readonly provider?: HarnessId;
  readonly defaultBranch?: string;
  readonly allowUnprotectedDefaultBranch?: boolean;
  readonly confirmation?: string;
  readonly requireVerifiedModels?: boolean;
  readonly json?: boolean;
}

/**
 * Narrows the config to one provider for a single-provider preflight. Roles
 * already on that provider keep their configured model; the others fall back
 * to that provider's presets. Exported for tests.
 */
export const scopeConfigToProvider = (config: ResolvedRunnerConfig, provider: HarnessId): ResolvedRunnerConfig => {
  const presets = Object.values(config.registry.models).filter((preset) => preset.harness === provider);
  const implementPreset =
    presets.find((p) => p.allowedRoles.includes("implement")) ?? presets[0];
  if (implementPreset === undefined) {
    throw new Error(`No model preset is registered for harness "${provider}".`);
  }

  const harnessDef = config.registry.harnesses[provider];
  const implementCredentialMode =
    config.roles.implement.harness === provider
      ? config.roles.implement.credentialMode
      : harnessDef.defaultCredentialMode;
  const makeRole = (role: Role, preset: typeof implementPreset): ResolvedRoleAssignment => {
    const existingRole = config.roles[role];
    const credentialMode =
      role === "pr-writer"
        ? existingRole?.harness === provider
          ? existingRole.credentialMode
          : implementCredentialMode
        : existingRole?.harness === provider
          ? existingRole.credentialMode
          : harnessDef.defaultCredentialMode;
    return {
      role,
      preset: preset.key,
      harness: provider,
      modelId: preset.modelId,
      underlyingModel: preset.underlyingModel ?? preset.modelId,
      verified: lookupModelVerification(provider, preset.modelId, preset.key, preset.verified, config.verifiedCapabilities),
      credentialMode,
      effortSupport: preset.defaultEffort !== undefined ? harnessDef.effortSupport : "not-requested",
      limits: existingRole?.limits ?? config.registry.defaultRoleLimits[role],
      ...(preset.defaultEffort !== undefined ? { effort: preset.defaultEffort } : {}),
    };
  };
  const configured = (role: Role): ResolvedRoleAssignment | undefined => {
    const existing = config.roles[role];
    return existing?.harness === provider ? existing : undefined;
  };

  const implement = configured("implement") ?? makeRole("implement", implementPreset);
  const fix = configured("fix") ?? makeRole("fix", implementPreset);
  const distinctReviewPreset = presets.find(
    (p) => p.allowedRoles.includes("review") && !sameUnderlyingModel(p.underlyingModel ?? p.modelId, implement.underlyingModel),
  );
  const review = configured("review") ?? makeRole("review", distinctReviewPreset ?? implementPreset);

  const defaultPrWriterKey = config.registry.defaultPrWriterPresets?.[provider];
  const defaultPrWriterPreset =
    defaultPrWriterKey !== undefined ? config.registry.models[defaultPrWriterKey] : undefined;
  const prWriterPreset =
    defaultPrWriterPreset !== undefined &&
    defaultPrWriterPreset.harness === provider &&
    defaultPrWriterPreset.allowedRoles.includes("pr-writer")
      ? defaultPrWriterPreset
      : presets.find((p) => p.allowedRoles.includes("pr-writer"));
  const prWriter =
    config.prCopyMode === "llm"
      ? (configured("pr-writer") ?? (prWriterPreset === undefined ? undefined : makeRole("pr-writer", prWriterPreset)))
      : undefined;

  return {
    ...config,
    prCopyMode: prWriter === undefined ? "deterministic" : "llm",
    requireDistinctReviewer: !sameUnderlyingModel(review.underlyingModel, implement.underlyingModel),
    roles: {
      implement,
      fix,
      review,
      ...(prWriter === undefined ? {} : { "pr-writer": prWriter }),
    },
  };
};

export interface PreflightCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly report?: PreflightReport;
  readonly liveProof?: LivePreflightProof;
}

const formatRefusal = (
  mode: RunMode,
  problems: readonly string[],
  secrets: readonly string[],
  asJson: boolean,
): PreflightCommandResult => {
  const safeProblems = problems.map((p) => sanitise(p, secrets, 500));
  if (asJson) {
    return {
      exitCode: 1,
      stdout: `${JSON.stringify({ ready: false, mode, stage: "startup", problems: safeProblems }, null, 2)}\n`,
      stderr: "",
    };
  }
  const markdown = [
    `## Sandcastle preflight (${mode}): refused to start`,
    "",
    ...safeProblems.map((p) => `- ${p}`),
    "",
  ].join("\n");
  return { exitCode: 1, stdout: markdown, stderr: "" };
};

export const runPreflightCommand = async (options: PreflightCommandOptions): Promise<PreflightCommandResult> => {
  const secrets = secretValuesFrom(options.env);
  const asJson = options.json === true;

  const loaded = loadRunnerConfig({
    rootDir: options.cwd,
    allowMissingDefaults: options.configPath === undefined,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  });
  if (!loaded.ok) {
    const problems = loaded.issues.map((issue) => `[${issue.code}] ${issue.path || "<root>"}: ${issue.message}`);
    return formatRefusal(options.mode, problems, secrets, asJson);
  }
  let config = loaded.config;
  if (options.provider !== undefined) {
    try {
      config = scopeConfigToProvider(config, options.provider);
    } catch (error) {
      return formatRefusal(
        options.mode,
        [error instanceof Error ? error.message : String(error)],
        secrets,
        asJson,
      );
    }
  }

  const envFilePath = join(options.cwd, ".sandcastle", ".env");
  const sandboxEnvFile = existsSync(envFilePath) ? readFileSync(envFilePath, "utf8") : undefined;

  if (options.mode === "simulated") {
    const startupProblems: string[] = [];
    const presentRealCreds = allProviderCredentialNames(config.registry).filter((name) => options.env[name] !== undefined);
    if (presentRealCreds.length > 0) {
      startupProblems.push(
        `Unset ${presentRealCreds.join(", ")}: simulated preflight must run without real provider credentials.`,
      );
    }
    startupProblems.push(...checkSandboxEnvFile(sandboxEnvFile, config.registry));
    if (startupProblems.length > 0) {
      return formatRefusal("simulated", startupProblems, secrets, asJson);
    }

    let scenario;
    try {
      scenario = parsePreflightScenario(options.scenario);
    } catch (error) {
      return formatRefusal("simulated", [error instanceof Error ? error.message : String(error)], secrets, asJson);
    }
    const plan = preflightScenarioPlan(scenario);
    const backend: PreflightRunnerBackend = options.runnerBackend ?? "process";

    const probe =
      backend === "process"
        ? createSimulatedProcessProbe({ repoDir: options.cwd, behaviours: plan.behaviours })
        : createSimulatedSandboxProbe({
            repoDir: options.cwd,
            config,
            runner: createSandcastleSandboxRunner({ runtime: backend, registry: config.registry }),
            branchPrefix: `sandcastle-preflight/${scenario}-${Date.now()}`,
            behaviours: plan.behaviours,
            logDir: join(options.cwd, ".sandcastle", "logs"),
          });

    const report = await runPreflight({
      mode: "simulated",
      config,
      hostEnv: simulatedHostEnvForConfig(config, plan),
      probe,
      probeLimits: plan.probeLimits,
      requireVerifiedModels: options.requireVerifiedModels ?? false,
    });

    const evaluation = evaluatePreflightScenario(scenario, report);
    const exitCode = evaluation.matched ? 0 : 1;

    if (asJson) {
      const payload = formatPreflightDiagnostics(report, secrets, {
        scenario,
        scenarioMatched: evaluation.matched,
        mismatches: evaluation.mismatches,
        runner: backend,
      });
      return { exitCode, stdout: `${JSON.stringify(payload, null, 2)}\n`, stderr: "", report };
    }

    const summary = renderPreflightSummary(report, secrets, `Sandcastle preflight (simulated: ${scenario})`);
    return { exitCode, stdout: summary, stderr: "", report };
  }

  // Live preflight mode
  let check: LiveCheck;
  try {
    check = parseLiveCheck(options.check);
  } catch (error) {
    return formatRefusal("live", [error instanceof Error ? error.message : String(error)], secrets, asJson);
  }

  const profile: ExecutionProfile = options.profile ?? (options.env.GITHUB_ACTIONS === "true" ? "ci" : "local");
  const requireVerifiedModels =
    options.requireVerifiedModels ?? (check === "unavailable-model" ? false : config.verifiedCapabilities.requireVerifiedModels);
  const activeHarnesses = [
    config.roles.implement.harness,
    config.roles.review.harness,
    config.roles.fix.harness,
    ...(config.prCopyMode === "llm" && config.roles["pr-writer"] !== undefined
      ? [config.roles["pr-writer"].harness]
      : []),
  ];

  const ciAllowUnprotected = options.allowUnprotectedDefaultBranch === true;
  const allowUnprotectedDefaultBranch = allowsUnprotectedDefaultBranchInCi(config, ciAllowUnprotected);
  const effectiveDefaultBranch =
    options.defaultBranch !== undefined && options.defaultBranch.trim() !== ""
      ? options.defaultBranch.trim()
      : profile === "ci"
        ? "main"
        : undefined;

  const startProblems = liveStartProblems({
    profile,
    env: options.env,
    check,
    requireVerifiedModels,
    activeHarnesses,
    registry: config.registry,
    expectedConfirmation: DEFAULT_LIVE_CONFIRMATION,
    ...(effectiveDefaultBranch !== undefined ? { defaultBranch: effectiveDefaultBranch } : {}),
    allowUnprotectedDefaultBranch,
    ...(options.confirmation !== undefined ? { confirmationInput: options.confirmation } : {}),
    ...(sandboxEnvFile !== undefined ? { sandboxEnvFile } : {}),
  });
  if (
    profile === "ci" &&
    config.allowUnprotectedDefaultBranch !== ciAllowUnprotected &&
    startProblems.some((problem) => problem.includes("GITHUB_REF_PROTECTED=true"))
  ) {
    startProblems.push(
      "Opting out of default-branch protection in CI requires BOTH allowUnprotectedDefaultBranch: true in config AND --allow-unprotected-default-branch (or workflow input allow-unprotected-default-branch: true).",
    );
  }
  if (startProblems.length > 0) {
    return formatRefusal("live", startProblems, secrets, asJson);
  }

  const unprotectedWarning =
    profile === "ci" && allowUnprotectedDefaultBranch && options.env.GITHUB_REF_PROTECTED !== "true"
      ? formatUnprotectedBranchWarning({
          defaultBranch: effectiveDefaultBranch ?? "main",
          ...(options.env.GITHUB_REPOSITORY !== undefined ? { repositoryId: options.env.GITHUB_REPOSITORY } : {}),
          stageLabel: "Live Preflight",
          reasons: [
            `GITHUB_REF_PROTECTED is "${options.env.GITHUB_REF_PROTECTED ?? "(unset)"}" for "${options.env.GITHUB_REF ?? "(unset)"}".`,
          ],
          secrets,
        })
      : undefined;
  if (unprotectedWarning !== undefined) {
    const summaryPath = options.env.GITHUB_STEP_SUMMARY;
    if (summaryPath !== undefined && summaryPath !== "") {
      appendFileSync(summaryPath, unprotectedWarning.markdown, "utf8");
    }
  }

  const runtime: ContainerRuntime =
    options.runnerBackend === "docker" || options.runnerBackend === "podman"
      ? options.runnerBackend
      : config.container.runtime;

  const effectiveConfig = check === "unavailable-model" ? withUnavailableModels(config) : config;
  const hostEnv = liveHostEnvForHarnesses(options.env, activeHarnesses, config.registry);
  // Strip live provider secrets from process.env once copied into hostEnv so child processes never inherit them.
  if (options.env === process.env) {
    for (const name of allProviderCredentialNames(config.registry)) {
      Reflect.deleteProperty(process.env, name);
    }
  }
  const authority = createLiveProofAuthority("live-sandbox-adapter");

  const probe = createLiveSandboxProbe({
    repoDir: options.cwd,
    config: effectiveConfig,
    runner: createSandcastleSandboxRunner({ runtime, registry: effectiveConfig.registry }),
    branchPrefix: `sandcastle-live-preflight/${check}-${Date.now()}`,
    authority,
    logDir: join(options.cwd, ".sandcastle", "logs"),
  });

  const report = await runPreflight({
    mode: "live",
    config: effectiveConfig,
    hostEnv,
    probe,
    probeLimits: DEFAULT_PROBE_LIMITS,
    requireVerifiedModels,
    verifyRoleProof: authority.verifyRoleProof,
    mintPreflightProof: authority.mintPreflightProof,
    ...(options.env.GITHUB_REPOSITORY !== undefined ? { repository: options.env.GITHUB_REPOSITORY } : {}),
    ...(options.env.GITHUB_SHA !== undefined ? { commitSha: options.env.GITHUB_SHA } : {}),
  });

  const expectedPass = check === "live";
  const exitCode = expectedPass ? (report.ready ? 0 : 1) : !report.ready ? 0 : 1;

  if (asJson) {
    const payload = formatPreflightDiagnostics(report, secrets, {
      check,
      profile,
      runner: runtime,
      ...(unprotectedWarning !== undefined ? { warnings: [unprotectedWarning.text] } : {}),
    });
    return {
      exitCode,
      stdout: `${JSON.stringify(payload, null, 2)}\n`,
      stderr: "",
      report,
      ...(report.liveProof !== undefined ? { liveProof: report.liveProof } : {}),
    };
  }

  const summary = renderPreflightSummary(report, secrets, `Sandcastle preflight (live: ${check})`);
  const warningPrefix =
    unprotectedWarning === undefined
      ? ""
      : options.env.GITHUB_ACTIONS === "true"
        ? unprotectedWarning.annotation
        : unprotectedWarning.markdown;
  return {
    exitCode,
    stdout: `${warningPrefix}${summary}`,
    stderr: "",
    report,
    ...(report.liveProof !== undefined ? { liveProof: report.liveProof } : {}),
  };
};
