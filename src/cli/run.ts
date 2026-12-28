/**
 * Full single-ticket `run` CLI command plus standalone `publish` and `report`
 * stage commands designed to compose cleanly with the 5-job GitHub Actions
 * security boundary (Plan & Claim, Engineer, Publish, Report, Settle Ticket).
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadRunnerConfig } from "../adapters/config-loader.ts";
import {
  createGitHubPullRequestPublisher,
  createGitHubReviewCheckReporter,
} from "../adapters/github-host.ts";
import { createGitHubHttpClient } from "../adapters/github-http.ts";
import { createNotifierFromConfig } from "../adapters/notifiers.ts";
import { createSimulatedFactory, dummyHostEnvForConfig } from "../adapters/simulated-factory.ts";
import {
  parseCheckpointRecord,
  type CheckpointRecord,
  type PublicationCheckpointState,
} from "../core/checkpoint.ts";
import type { RunMode } from "../core/claim-gate.ts";
import type { ContainerRuntime, ResolvedRunnerConfig } from "../core/config-schema.ts";
import { allProviderCredentialNames } from "../core/credential-guard.ts";
import type { GitHostCheckReporter, GitHostPublisher, NotificationEvent } from "../core/engine-ports.ts";
import { checkSandboxEnvFile } from "../core/env-guard.ts";
import { describeResult, SIMULATED_ISSUE_ID } from "../core/implement-scenarios.ts";
import { DEFAULT_APPROVAL_CHECK_NAME } from "../core/issue-tracker.ts";
import {
  publishApprovedPullRequest,
  reportIndependentReviewCheck,
} from "../core/publish-report.ts";
import { sanitise, secretValuesFrom } from "../core/redaction.ts";
import type { CliResult } from "./index.ts";
import { runLocalDelivery } from "./run-local.ts";
import { exitCodeFor, formatRunTicketJson, refuseToStart, writeRunSummary } from "./run-output.ts";

export interface RunCliOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchFn?: typeof fetch;
  readonly publisher?: GitHostPublisher;
  readonly checkReporter?: GitHostCheckReporter;
  readonly writeStepSummary?: (markdown: string) => void;
  /** Receives redacted progress lines while a local run is working. */
  readonly onProgress?: (line: string) => void;
  /** Stops a local run early. Without it, the first Ctrl-C or SIGTERM does. */
  readonly interrupt?: AbortSignal;
  /** Config the caller already loaded and checked, such as the bundled action's config snapshot. Used instead of reading one from `cwd`. */
  readonly config?: ResolvedRunnerConfig;
}

const takeFlagValue = (args: readonly string[], index: number, flag: string): string => {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Flag ${flag} requires a value.`);
  }
  return value;
};

const writeJsonAtomic = (filePath: string, data: unknown): void => {
  const tempPath = join(dirname(filePath), `.checkpoint.${String(process.pid)}.${String(Date.now())}.tmp`);
  writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tempPath, filePath);
};

const readCheckpointFile = (
  checkpointPath: string,
): { readonly ok: true; readonly record: CheckpointRecord } | { readonly ok: false; readonly reason: string } => {
  if (!existsSync(checkpointPath)) {
    return { ok: false, reason: `Checkpoint file not found: ${checkpointPath}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(checkpointPath, "utf8")) as unknown;
  } catch (error) {
    return { ok: false, reason: `Invalid JSON in checkpoint file: ${error instanceof Error ? error.message : String(error)}` };
  }
  return parseCheckpointRecord(raw);
};

/**
 * Executes the full single-ticket `run` CLI command:
 * `preflight -> claim -> implement -> verify -> review <-> fix -> pr-copy -> publish -> report`.
 */
export const runDeliveryCommand = async (
  args: readonly string[],
  options: RunCliOptions = {},
): Promise<CliResult> => {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const hostSecrets = secretValuesFrom(env);

  let requestedMode: RunMode | undefined;
  let profile: "local" | undefined;
  let runtime: ContainerRuntime | undefined;
  let stateDir: string | undefined;
  let ticketId: string | undefined;
  let configPath: string | undefined;
  let repo: string | undefined;
  let baseBranch: string | undefined;
  let baseSha: string | undefined;
  let stopAfterVerify = false;
  let stopAfterReview = false;
  let json = false;

  try {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === undefined) continue;
      if (arg === "--mode") {
        const val = takeFlagValue(args, i, "--mode");
        if (val !== "simulated" && val !== "live") {
          throw new Error(`Invalid --mode "${val}". Use "simulated" or "live".`);
        }
        requestedMode = val;
        i += 1;
      } else if (arg === "--profile") {
        const val = takeFlagValue(args, i, "--profile");
        if (val !== "local") {
          throw new Error(`Invalid --profile "${val}". Use "local"; CI runs use the separate workflow stages.`);
        }
        profile = val;
        i += 1;
      } else if (arg === "--runtime") {
        const val = takeFlagValue(args, i, "--runtime");
        if (val !== "docker" && val !== "podman") {
          throw new Error(`Invalid --runtime "${val}". Use "docker" or "podman".`);
        }
        runtime = val;
        i += 1;
      } else if (arg === "--state-dir") {
        stateDir = takeFlagValue(args, i, "--state-dir");
        i += 1;
      } else if (arg === "--ticket" || arg === "--issue") {
        ticketId = takeFlagValue(args, i, arg);
        i += 1;
      } else if (arg === "--config") {
        configPath = takeFlagValue(args, i, "--config");
        i += 1;
      } else if (arg === "--repo") {
        repo = takeFlagValue(args, i, "--repo");
        i += 1;
      } else if (arg === "--base-branch") {
        baseBranch = takeFlagValue(args, i, "--base-branch");
        i += 1;
      } else if (arg === "--base-sha") {
        baseSha = takeFlagValue(args, i, "--base-sha");
        i += 1;
      } else if (arg === "--stop-after-verify") {
        stopAfterVerify = true;
      } else if (arg === "--stop-after-review") {
        stopAfterReview = true;
      } else if (arg === "--json") {
        json = true;
      } else {
        throw new Error(`Unknown run option "${arg}".`);
      }
    }
    if (profile === "local" && requestedMode === "simulated") {
      throw new Error("--profile local runs real models, so it cannot be combined with --mode simulated.");
    }
    if (profile === undefined && (runtime !== undefined || stateDir !== undefined)) {
      throw new Error("--runtime and --state-dir only apply to --profile local.");
    }
    if ((baseBranch === undefined) !== (baseSha === undefined)) {
      throw new Error("--base-branch and --base-sha must be given together.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, stdout: "", stderr: `${sanitise(message, hostSecrets, 500)}\n` };
  }

  const loadedConfig = loadRunnerConfig({
    rootDir: cwd,
    allowMissingDefaults: configPath === undefined,
    ...(configPath !== undefined ? { configPath } : {}),
  });
  if (!loadedConfig.ok) {
    const lines = loadedConfig.issues.map((issue) => `[${issue.code}] ${issue.path || "<root>"}: ${issue.message}`);
    return { exitCode: 1, stdout: "", stderr: `${lines.join("\n")}\n` };
  }
  const { config } = loadedConfig;

  if (profile === "local") {
    return runLocalDelivery(
      {
        config,
        json,
        stopAfterVerify,
        stopAfterReview,
        ...(ticketId === undefined ? {} : { ticketId }),
        ...(repo === undefined ? {} : { repo }),
        ...(runtime === undefined ? {} : { runtime }),
        ...(stateDir === undefined ? {} : { stateDir }),
        ...(baseBranch === undefined || baseSha === undefined ? {} : { baseOverride: { branch: baseBranch, sha: baseSha } }),
      },
      options,
    );
  }

  if (requestedMode === "live") {
    const targetRepo = repo ?? env.GITHUB_REPOSITORY;
    const problems: string[] = [];
    if (targetRepo === undefined || targetRepo.trim() === "") {
      problems.push("Missing repository slug: pass --repo <owner/name> or set GITHUB_REPOSITORY.");
    }
    if (ticketId === undefined || ticketId.trim() === "") {
      problems.push("Missing ticket identifier: pass --ticket <id>.");
    }
    if (config.checks.command === undefined || config.checks.command.trim() === "") {
      problems.push("Missing checks.command in sandcastle-runner configuration.");
    }
    const envFilePath = join(cwd, ".sandcastle", ".env");
    const sandboxEnvFile = existsSync(envFilePath) ? readFileSync(envFilePath, "utf8") : undefined;
    problems.push(...checkSandboxEnvFile(sandboxEnvFile, config.registry));
    if (problems.length === 0) {
      problems.push(
        "Live single-process execution requires an active sandbox runtime profile; run it on your own machine with `--profile local`, or invoke the separated CI jobs (`publish` / `report`).",
      );
    }
    return refuseToStart(problems, hostSecrets, json);
  }

  // Simulated mode: enforce zero real provider credentials, then run the full end-to-end delivery pipeline.
  const startupProblems: string[] = [];
  const presentRealCreds = allProviderCredentialNames(config.registry).filter((name) => env[name] !== undefined);
  if (presentRealCreds.length > 0) {
    startupProblems.push(
      `Unset ${presentRealCreds.join(", ")}: simulated run must execute with zero real provider credentials.`,
    );
  }
  const envFilePath = join(cwd, ".sandcastle", ".env");
  const sandboxEnvFile = existsSync(envFilePath) ? readFileSync(envFilePath, "utf8") : undefined;
  startupProblems.push(...checkSandboxEnvFile(sandboxEnvFile, config.registry));
  if (startupProblems.length > 0) {
    return refuseToStart(startupProblems, hostSecrets, json);
  }

  const factory = await createSimulatedFactory({
    config,
    enablePublishReport: true,
    ...(repo === undefined ? {} : { repo }),
  });

  try {
    const result = await factory.run({
      ticketId: ticketId ?? SIMULATED_ISSUE_ID,
      behaviour: "complete",
      reviewerBehaviour: "approve-first",
      stopAfterVerify,
      stopAfterReview,
      ...(baseBranch !== undefined && baseSha !== undefined ? { baseOverride: { branch: baseBranch, sha: baseSha } } : {}),
    });

    const exitCode = exitCodeFor(result);

    if (json) {
      return { exitCode, stdout: `${JSON.stringify(formatRunTicketJson(result), null, 2)}\n`, stderr: "" };
    }

    const redactList = [...hostSecrets, ...Object.values(dummyHostEnvForConfig(config))];
    const markdown = [
      `## Sandcastle delivery run (${result.displayId})`,
      "",
      ...describeResult(result, redactList),
      "",
    ].join("\n");

    writeRunSummary(markdown, options);

    return { exitCode, stdout: markdown, stderr: "" };
  } finally {
    factory.cleanup();
  }
};

/**
 * Sends the configured "pull request published" alerts and returns redacted
 * warnings. It never fails the stage, whose pull request already exists. Alert
 * commands are left out: this stage holds a write token and runs nothing from a checkout.
 */
const announcePublication = async (
  event: Extract<NotificationEvent, { readonly type: "pr-published" }>,
  options: RunCliOptions & { readonly env: Readonly<Record<string, string | undefined>> },
  secrets: readonly string[],
): Promise<readonly string[]> => {
  const cwd = options.cwd ?? process.cwd();
  const loaded =
    options.config === undefined
      ? loadRunnerConfig({ rootDir: cwd, allowMissingDefaults: true })
      : { ok: true as const, config: options.config };
  if (!loaded.ok) return ["No alert was sent: the sandcastle-runner configuration is invalid."];
  const failures: string[] = [];
  const { notifier, warnings } = createNotifierFromConfig({
    targets: loaded.config.notifier.targets.map((target) =>
      target.type === "local" ? { type: "local", ...(target.file === undefined ? {} : { file: target.file }) } : target,
    ),
    cwd,
    env: options.env,
    secrets,
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
    onFailure: ({ target, error }) => {
      failures.push(`The ${target} alert was not delivered: ${error}`);
    },
  });
  await notifier.notify(event);
  return [...warnings, ...failures].map((warning) => sanitise(warning, secrets, 500));
};

/**
 * Standalone Publish stage CLI command (`sandcastle-runner publish`).
 * Uses ONLY `GITHUB_PUBLISH_TOKEN` (or `GITHUB_TOKEN`) with Contents + PR + Issues scope
 * — never writes GitHub Checks and never executes candidate code.
 */
export const runPublishCommand = async (
  args: readonly string[],
  options: RunCliOptions = {},
): Promise<CliResult> => {
  const env = options.env ?? process.env;
  const hostSecrets = secretValuesFrom(env);

  let checkpointPath: string | undefined;
  let repo: string | undefined;
  let json = false;

  try {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === undefined) continue;
      if (arg === "--checkpoint") {
        checkpointPath = takeFlagValue(args, i, "--checkpoint");
        i += 1;
      } else if (arg === "--repo") {
        repo = takeFlagValue(args, i, "--repo");
        i += 1;
      } else if (arg === "--json") {
        json = true;
      } else {
        throw new Error(`Unknown publish option "${arg}".`);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, stdout: "", stderr: `${sanitise(message, hostSecrets, 500)}\n` };
  }

  if (checkpointPath === undefined) {
    return { exitCode: 1, stdout: "", stderr: "Missing required --checkpoint <path> flag.\n" };
  }

  const parsed = readCheckpointFile(checkpointPath);
  if (!parsed.ok) {
    return { exitCode: 1, stdout: "", stderr: `${parsed.reason}\n` };
  }
  const checkpoint = parsed.record;
  const targetRepo = repo ?? env.GITHUB_REPOSITORY ?? checkpoint.repositoryId;
  const approval = checkpoint.reviewState?.approvedEvidence;
  const prCopyState = checkpoint.prCopyState;

  if (approval === undefined || prCopyState === undefined || checkpoint.headSha === null) {
    const detail = "Checkpoint does not contain approved review evidence, PR copy, and a valid headSha.";
    return json
      ? { exitCode: 1, stdout: `${JSON.stringify({ ok: false, code: "invalid-approval", detail }, null, 2)}\n`, stderr: "" }
      : { exitCode: 1, stdout: "", stderr: `${detail}\n` };
  }

  let publisher = options.publisher;
  if (publisher === undefined) {
    const token = env.GITHUB_PUBLISH_TOKEN ?? env.GITHUB_TOKEN;
    if (token === undefined || token.trim() === "") {
      const detail = "Missing GitHub publish token: set GITHUB_PUBLISH_TOKEN (or GITHUB_TOKEN).";
      return json
        ? { exitCode: 1, stdout: `${JSON.stringify({ ok: false, code: "publish-api-error", detail }, null, 2)}\n`, stderr: "" }
        : { exitCode: 1, stdout: "", stderr: `${detail}\n` };
    }
    const client = createGitHubHttpClient(token.trim(), options.fetchFn);
    publisher = createGitHubPullRequestPublisher({ repo: targetRepo, client });
  }

  const result = await publishApprovedPullRequest({
    publisher,
    repositoryId: targetRepo,
    ticketId: checkpoint.ticketId,
    branch: checkpoint.branch,
    base: { branch: checkpoint.baseBranch, sha: checkpoint.baseSha },
    headSha: checkpoint.headSha,
    policyDigest: checkpoint.policyDigest,
    approval,
    prCopy: { title: prCopyState.title, body: prCopyState.body },
    keepExistingCopy: checkpoint.keepCopyOfPull !== undefined,
    secrets: hostSecrets,
  });

  if (!result.ok) {
    const safeDetail = sanitise(result.detail, hostSecrets, 1_000);
    return json
      ? { exitCode: 1, stdout: `${JSON.stringify({ ok: false, code: result.code, detail: safeDetail }, null, 2)}\n`, stderr: "" }
      : { exitCode: 1, stdout: "", stderr: `Publish refused (${result.code}): ${safeDetail}\n` };
  }

  const nextPubState: PublicationCheckpointState = {
    prNumber: result.pull.number,
    prUrl: result.pull.url,
    baseBranch: result.pull.baseRef,
    baseSha: result.pull.baseSha,
    headSha: result.pull.headSha,
    title: result.keptCopy?.title ?? prCopyState.title,
    bodyDigest: result.keptCopy?.bodyDigest ?? prCopyState.bodyDigest,
    action: result.action,
    checkReported: checkpoint.publicationState?.checkReported ?? false,
    ...(checkpoint.publicationState?.checkName === undefined ? {} : { checkName: checkpoint.publicationState.checkName }),
    ...(checkpoint.publicationState?.checkRunId === undefined ? {} : { checkRunId: checkpoint.publicationState.checkRunId }),
    ...(checkpoint.publicationState?.checkExternalId === undefined
      ? {}
      : { checkExternalId: checkpoint.publicationState.checkExternalId }),
  };

  const updatedCheckpoint: CheckpointRecord = {
    ...checkpoint,
    stage: "published",
    updatedAt: new Date().toISOString(),
    publicationState: nextPubState,
  };
  writeJsonAtomic(checkpointPath, updatedCheckpoint);
  const warnings = await announcePublication(
    {
      type: "pr-published",
      repositoryId: targetRepo,
      ticketId: checkpoint.ticketId,
      displayId: /^\d+$/.test(checkpoint.ticketId) ? `#${checkpoint.ticketId}` : checkpoint.ticketId,
      branch: checkpoint.branch,
      baseBranch: checkpoint.baseBranch,
      baseSha: checkpoint.baseSha,
      headSha: checkpoint.headSha,
      prNumber: result.pull.number,
      prUrl: result.pull.url,
      action: result.action,
      runId: checkpoint.runId,
      timestamp: updatedCheckpoint.updatedAt,
    },
    { ...options, env },
    hostSecrets,
  );
  const stderr = warnings.map((warning) => `${warning}\n`).join("");

  if (json) {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, action: result.action, autoMerge: result.autoMerge, pull: result.pull }, null, 2)}\n`,
      stderr,
    };
  }
  return {
    exitCode: 0,
    stdout: `Published PR #${String(result.pull.number)} (${result.action}): ${result.pull.url}\n`,
    stderr,
  };
};

/**
 * Standalone Report stage CLI command (`sandcastle-runner report`).
 * Uses ONLY `GITHUB_REPORT_TOKEN` / `GITHUB_CHECKS_TOKEN` (or `GITHUB_TOKEN`)
 * with Checks-write-only scope — re-validates remote PR state against trusted
 * review approval and publishes the `pr-<number>:<baseSha>` check run.
 */
export const runReportCommand = async (
  args: readonly string[],
  options: RunCliOptions = {},
): Promise<CliResult> => {
  const env = options.env ?? process.env;
  const hostSecrets = secretValuesFrom(env);

  let checkpointPath: string | undefined;
  let repo: string | undefined;
  let checkName = DEFAULT_APPROVAL_CHECK_NAME;
  let prNumberOverride: number | undefined;
  let json = false;

  try {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === undefined) continue;
      if (arg === "--checkpoint") {
        checkpointPath = takeFlagValue(args, i, "--checkpoint");
        i += 1;
      } else if (arg === "--repo") {
        repo = takeFlagValue(args, i, "--repo");
        i += 1;
      } else if (arg === "--check-name") {
        checkName = takeFlagValue(args, i, "--check-name");
        i += 1;
      } else if (arg === "--pr") {
        const rawPr = Number(takeFlagValue(args, i, "--pr"));
        if (!Number.isInteger(rawPr) || rawPr <= 0) {
          throw new Error(`Invalid --pr value "${args[i + 1] ?? ""}". Must be a positive integer.`);
        }
        prNumberOverride = rawPr;
        i += 1;
      } else if (arg === "--json") {
        json = true;
      } else {
        throw new Error(`Unknown report option "${arg}".`);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, stdout: "", stderr: `${sanitise(message, hostSecrets, 500)}\n` };
  }

  if (checkpointPath === undefined) {
    return { exitCode: 1, stdout: "", stderr: "Missing required --checkpoint <path> flag.\n" };
  }

  const parsed = readCheckpointFile(checkpointPath);
  if (!parsed.ok) {
    return { exitCode: 1, stdout: "", stderr: `${parsed.reason}\n` };
  }
  const checkpoint = parsed.record;
  const targetRepo = repo ?? env.GITHUB_REPOSITORY ?? checkpoint.repositoryId;
  const approval = checkpoint.reviewState?.approvedEvidence;
  const prNumber = prNumberOverride ?? checkpoint.publicationState?.prNumber;

  if (approval === undefined || prNumber === undefined) {
    const detail = "Checkpoint does not contain approved review evidence and a published PR number.";
    return json
      ? { exitCode: 1, stdout: `${JSON.stringify({ ok: false, code: "invalid-approval", detail }, null, 2)}\n`, stderr: "" }
      : { exitCode: 1, stdout: "", stderr: `${detail}\n` };
  }

  let reporter = options.checkReporter;
  if (reporter === undefined) {
    const token = env.GITHUB_REPORT_TOKEN ?? env.GITHUB_CHECKS_TOKEN ?? env.GITHUB_TOKEN;
    if (token === undefined || token.trim() === "") {
      const detail = "Missing GitHub report token: set GITHUB_REPORT_TOKEN (or GITHUB_CHECKS_TOKEN / GITHUB_TOKEN).";
      return json
        ? { exitCode: 1, stdout: `${JSON.stringify({ ok: false, code: "check-api-error", detail }, null, 2)}\n`, stderr: "" }
        : { exitCode: 1, stdout: "", stderr: `${detail}\n` };
    }
    const client = createGitHubHttpClient(token.trim(), options.fetchFn);
    reporter = createGitHubReviewCheckReporter({ repo: targetRepo, client });
  }

  const result = await reportIndependentReviewCheck({
    reporter,
    repositoryId: targetRepo,
    prNumber,
    approval,
    policyDigest: checkpoint.policyDigest,
    checkName,
    secrets: hostSecrets,
  });

  if (!result.ok) {
    const safeDetail = sanitise(result.detail, hostSecrets, 1_000);
    if (checkpoint.publicationState !== undefined) {
      writeJsonAtomic(checkpointPath, {
        ...checkpoint,
        stage: "published",
        updatedAt: new Date().toISOString(),
        publicationState: {
          ...checkpoint.publicationState,
          checkReported: false,
          checkReportError: safeDetail,
        },
      });
    }
    return json
      ? { exitCode: 1, stdout: `${JSON.stringify({ ok: false, code: result.code, detail: safeDetail }, null, 2)}\n`, stderr: "" }
      : { exitCode: 1, stdout: "", stderr: `Report refused (${result.code}): ${safeDetail}\n` };
  }

  if (checkpoint.publicationState !== undefined) {
    writeJsonAtomic(checkpointPath, {
      ...checkpoint,
      stage: "reported",
      updatedAt: new Date().toISOString(),
      publicationState: {
        ...checkpoint.publicationState,
        checkReported: true,
        checkName: result.checkName,
        checkRunId: result.checkRun.id,
        checkExternalId: result.externalId,
      },
    });
  }

  if (json) {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, checkName: result.checkName, externalId: result.externalId, checkRun: result.checkRun }, null, 2)}\n`,
      stderr: "",
    };
  }
  return {
    exitCode: 0,
    stdout: `Reported independent review check "${result.checkName}" (${result.externalId}) on PR #${String(prNumber)}.\n`,
    stderr: "",
  };
};
