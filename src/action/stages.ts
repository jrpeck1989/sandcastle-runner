/**
 * Trusted stage dispatcher for the bundled Node 24 GitHub Action.
 *
 * Every stage executes strictly from the released bundle (`bundle/action/index.js`
 * + `bundle/skills`) and enforces the 5-job security boundary:
 * - `plan-claim`: read + issue-labelling token only; never runs candidate code.
 * - `engineer`: zero GitHub tokens; single provider credential per job/container;
 *   verification runs in a fresh secret-free container; exports sanitised artifacts.
 * - `publish`: Contents + PR + Issues token only (never Checks write); never runs
 *   candidate code; saves verified branch and idempotently opens/updates PR.
 * - `report`: Checks-write-only token; revalidates review record against remote
 *   PR number, base SHA, and head SHA; posts independent review check.
 * - `settle`: Issues-write-only token; moves the ticket to `awaiting-human`, or to
 *   `blocked` with a comment; never runs candidate code or reads its artifacts.
 * - `preflight`: simulated or single-provider protected live preflight.
 * - `simulate`: full zero-secret simulation suite or single scenario.
 * - `stack`: opt-in `github-native` stack registration.
 * - `record-delivery`: opt-in; contents-write token. Saves the ticket's fix budget
 *   before Settle releases the ticket. Never runs candidate code or a model.
 * - `drain`: opt-in; Publish's token class. Restacks open PRs and decides
 *   whether another ticket can run. Never runs candidate code or a model.
 * - `continue-drain`: Actions-write-only token; starts the next workflow run.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gitHttpAuthEnv, importAndPushCandidateBundle } from "../adapters/candidate-bundle.ts";
import { loadRunnerConfig } from "../adapters/config-loader.ts";
import { gitTry } from "../adapters/git.ts";
import { ORCHESTRATOR_GIT_FLAGS } from "../adapters/git-workspace.ts";
import { readGitHubBranchProtection } from "../adapters/github-branch-protection.ts";
import { createGitHubHttpClient, createGitHubReadOnlyTransport } from "../adapters/github-http.ts";
import { createGitHubPullEvidenceReader } from "../adapters/github-pull-evidence.ts";
import { createGitHubStackRegistrar } from "../adapters/github-stacks.ts";
import { runPreflightCommand } from "../adapters/preflight-runner.ts";
import { createSimulatedFactory, dummyHostEnvForConfig, type SimulatedFactory } from "../adapters/simulated-factory.ts";
import { loadBundledSkills } from "../adapters/skills-loader.ts";
import { createTrackerFromConfig } from "../adapters/tracker-factory.ts";
import type { CliResult } from "../cli/index.ts";
import { writeRunSummary } from "../cli/run-output.ts";
import { runDeliveryCommand, runPublishCommand, runReportCommand } from "../cli/run.ts";
import { runSimulateCommand } from "../cli/simulate.ts";
import {
  ACTION_STAGES,
  allowsUnprotectedDefaultBranchInCi,
  annotationCommand,
  DELIVERY_PLAN_SCHEMA_VERSION,
  ENGINEER_ROLE_SCOPES,
  errorCommand,
  fixCycleLimitWarning,
  formatGitHubOutputs,
  formatUnprotectedBranchWarning,
  parseDeliveryPlan,
  planProviderTopology,
  SIMULATED_REVIEWS,
  validateContinueDrainContext,
  validateDrainContext,
  validateEngineerContext,
  validatePlanClaimContext,
  validatePublishContext,
  validateReportContext,
  validateSettleContext,
  type DeliveryPlanRecord,
  type EngineerRoleScope,
  type SimulatedReview,
  type TicketContextRecord,
} from "../core/action-stages.ts";
import { errorMessage } from "../core/bounded-sandbox.ts";
import {
  computePolicyDigest,
  parseCheckpointRecord,
  type CheckpointRecord,
} from "../core/checkpoint.ts";
import { validateParentSpecification, type RunMode } from "../core/claim-gate.ts";
import {
  CONFIG_SCHEMA_VERSION,
  parseRunnerConfig,
  type ConfigIssue,
  type ResolvedRunnerConfig,
} from "../core/config-schema.ts";
import type { RunTicketResult } from "../core/delivery-engine.ts";
import { formatTicketId } from "../core/dependency-graph.ts";
import { evaluateBranchProtection, isOptOutEligibleBranchProtectionFailure } from "../core/doctor.ts";
import { isHarnessId, type HarnessId } from "../core/harness-registry.ts";
import { SIMULATED_ISSUE_ID } from "../core/implement-scenarios.ts";
import { factoryBranch, type BaseRef } from "../core/issue-branch.ts";
import {
  queuePolicyFromConfig,
  resolveDoneLabel,
  resolveLabelVocabulary,
  stageLabelFor,
  type ParentSpec,
  type QueueSnapshot,
  type TicketStage,
  type QueuePolicy,
} from "../core/issue-tracker.ts";
import { reconcileLinearSnapshot } from "../core/linear-tracker.ts";
import { syncNativeStacks, type GitHubStackRegistrar } from "../core/native-stacks.ts";
import { describeSkippedPlanClaim } from "../core/plan-claim-summary.ts";
import { parseRepositorySlug, previewQueue, type NextCandidate, type QueueAction } from "../core/queue-preview.ts";
import { redactSecrets, sanitise, secretValuesFrom } from "../core/redaction.ts";
import { loaded, missing, type NativeStack } from "../core/pull-evidence.ts";
import { validateReviewApproval } from "../core/review-verdict.ts";
import { engineerFailureKind } from "../core/engineer-failure.ts";
import { decideSettlement, parseSettleJobs, renderSettleHandover } from "../core/settle-ticket.ts";
import {
  deliveryFrom,
  DRAIN_COUNT_INPUT,
  drainsQueue,
  followUpProblem,
  parseDeliveryEnding,
  parseDrainCount,
  trackerSupportsCiDrain,
} from "../core/stack-drain.ts";
import { ticketLimitOf } from "../core/stack-queue.ts";
import { continueDrain, runDrain, saveDelivery } from "./drain.ts";
import { finishEngineerJob } from "./engineer-result.ts";
import { runLiveEngineer } from "./live-engineer.ts";
import { exportStartingBranch, planStackWork, type StackPlan } from "./stack-plan.ts";

type HostEnv = Readonly<Record<string, string | undefined>>;

export interface ActionContext {
  readonly cwd: string;
  readonly env: HostEnv;
  readonly fetchFn?: typeof fetch;
  /** Optional git remote URL override for Publish bundle push (used in integration tests). */
  readonly gitRemoteUrl?: string;
  /** Optional live log sink for streaming progress output during long-running stages. */
  readonly writeLog?: (chunk: string) => void;
}

/** GitHub Actions passes input `config-path` as `INPUT_CONFIG-PATH`. */
export const actionInput = (env: HostEnv, name: string): string | undefined => {
  const value = env[`INPUT_${name.toUpperCase()}`]?.trim();
  return value === "" ? undefined : value;
};

const optionalFlag = (flag: string, value: string | undefined): readonly string[] =>
  value === undefined ? [] : [flag, value];

const writeOutputs = (env: HostEnv, outputs: Readonly<Record<string, string>>): void => {
  const outputPath = env.GITHUB_OUTPUT;
  if (outputPath !== undefined && outputPath.trim() !== "") {
    appendFileSync(outputPath, formatGitHubOutputs(outputs), "utf8");
  }
};

const writeJsonFile = (filePath: string, value: unknown): void => {
  mkdirSync(resolve(filePath, ".."), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
};

/** Later jobs run in an empty workspace, so Plan & Claim hands them the consumer config inside the plan artifact. */
const CONFIG_SNAPSHOT_FILENAME = "runner-config.json";

const writeConfigSnapshot = (outDir: string, sourcePath: string | undefined): void => {
  const raw: unknown =
    sourcePath === undefined ? { schemaVersion: CONFIG_SCHEMA_VERSION } : JSON.parse(readFileSync(sourcePath, "utf8"));
  writeJsonFile(join(outDir, CONFIG_SNAPSHOT_FILENAME), raw);
};

const configIssuesResult = (issues: readonly ConfigIssue[]): CliResult => {
  const lines = issues.map((i) => `[${i.code}] ${i.path || "<root>"}: ${i.message}`);
  return { exitCode: 1, stdout: errorCommand(lines.join("; ")), stderr: `${lines.join("\n")}\n` };
};

type StageConfig =
  | { readonly ok: true; readonly config: ResolvedRunnerConfig }
  | { readonly ok: false; readonly result: CliResult };

/**
 * Loads a downstream stage's config: an explicit `config-path` in the workspace,
 * else the snapshot Plan & Claim wrote into `artifact-dir` (which must still
 * match the plan's policy digest), else the built-in defaults.
 */
const loadStageConfig = (cwd: string, configPath: string | undefined, artifactDir: string | undefined): StageConfig => {
  const snapshotDir = configPath === undefined && artifactDir !== undefined ? resolve(cwd, artifactDir) : undefined;
  if (snapshotDir === undefined || !existsSync(join(snapshotDir, CONFIG_SNAPSHOT_FILENAME))) {
    const loaded = loadRunnerConfig({
      rootDir: cwd,
      allowMissingDefaults: configPath === undefined,
      ...(configPath !== undefined ? { configPath } : {}),
    });
    return loaded.ok ? { ok: true, config: loaded.config } : { ok: false, result: configIssuesResult(loaded.issues) };
  }
  const loaded = loadRunnerConfig({ rootDir: snapshotDir, configPath: CONFIG_SNAPSHOT_FILENAME });
  if (!loaded.ok) return { ok: false, result: configIssuesResult(loaded.issues) };
  const planFile = join(snapshotDir, "delivery-plan.json");
  if (existsSync(planFile)) {
    const parsed = parseDeliveryPlan(JSON.parse(readFileSync(planFile, "utf8")) as unknown);
    if (!parsed.ok) {
      return { ok: false, result: { exitCode: 1, stdout: errorCommand(`Invalid delivery plan: ${parsed.reason}`), stderr: "" } };
    }
    const digest = computePolicyDigest({
      config: loaded.config,
      checkCommand: loaded.config.checks.command ?? "true",
      skillsCommit: loadBundledSkills().commit,
    });
    if (parsed.plan.policyDigest !== undefined && parsed.plan.policyDigest !== digest) {
      const message = "The config snapshot in the plan artifact does not match the plan's policy digest. Refusing to run with a changed config.";
      return { ok: false, result: { exitCode: 1, stdout: errorCommand(message), stderr: "" } };
    }
  }
  return { ok: true, config: loaded.config };
};

const parseMode = (raw: string | undefined): RunMode => {
  const value = (raw ?? "simulated").trim();
  if (value === "simulated" || value === "live") return value;
  throw new Error(`Invalid mode "${value}". Use "simulated" or "live".`);
};

const parseProvider = (raw: string | undefined): HarnessId | undefined => {
  if (raw === undefined) return undefined;
  if (!isHarnessId(raw)) {
    throw new Error(`Invalid provider "${raw}".`);
  }
  return raw;
};

const parseRoleScope = (raw: string | undefined): EngineerRoleScope => {
  const value = (raw ?? "all").trim();
  if ((ENGINEER_ROLE_SCOPES as readonly string[]).includes(value)) {
    return value as EngineerRoleScope;
  }
  throw new Error(`Invalid role-scope "${value}". Use one of: ${ENGINEER_ROLE_SCOPES.join(", ")}.`);
};

const parseSimulatedReview = (raw: string | undefined, mode: RunMode): SimulatedReview => {
  const value = (raw ?? "approve").trim();
  const review = SIMULATED_REVIEWS.find((known) => known === value);
  if (review === undefined) {
    throw new Error(`Invalid simulated-review "${value}". Use one of: ${SIMULATED_REVIEWS.join(", ")}.`);
  }
  if (review !== "approve" && mode !== "simulated") {
    throw new Error(`simulated-review "${review}" only works in simulated mode. A live run uses the real reviewer.`);
  }
  return review;
};

const planOutputs = (
  plan: DeliveryPlanRecord,
  config: ResolvedRunnerConfig,
  drains: boolean,
  planPath?: string,
): Record<string, string> => ({
  should_run: plan.shouldRun ? "true" : "false",
  ticket_id: plan.ticketId ?? "",
  branch: plan.branch ?? "",
  base_branch: plan.baseBranch ?? plan.defaultBranch,
  base_sha: plan.baseSha ?? "",
  provider_mode: plan.providerTopology.mode,
  single_provider: plan.providerTopology.singleProvider ?? "",
  implement_provider: plan.providerTopology.roleProviders.implement,
  review_provider: plan.providerTopology.roleProviders.review,
  fix_provider: plan.providerTopology.roleProviders.fix,
  pr_writer_provider: plan.providerTopology.roleProviders.prWriter ?? "",
  stack_mode: plan.stackMode,
  auto_drain: drains ? "true" : "false",
  // Settle Ticket reads this instead of the plan artifact, so it still works if that upload failed.
  tracker_config: JSON.stringify(config.tracker),
  ...(planPath === undefined ? {} : { plan_path: planPath }),
});

const readHeadSha = async (cwd: string): Promise<string> => {
  const head = await gitTry(["rev-parse", "HEAD"], { cwd });
  const sha = head.code === 0 ? head.stdout.trim() : "";
  return /^[0-9a-f]{40}$/.test(sha) ? sha : "0".repeat(40);
};

/**
 * Bundles the verified base commit for Engineer, which has no GitHub credentials.
 * A stacked ticket's base is its parent's branch, which the default-branch
 * checkout does not contain, so that branch is fetched first. The bundle names
 * the base as `refs/heads/<baseBranch>`.
 */
export const createBaseBundle = async (options: {
  readonly cwd: string;
  readonly bundlePath: string;
  readonly baseBranch: string;
  readonly baseSha: string;
  /** Read token for the fetch. Passed through git's environment, never its arguments. */
  readonly token: string;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> => {
  const { cwd, bundlePath, baseBranch, baseSha, token } = options;
  const authEnv = gitHttpAuthEnv(token);
  const authOpts = Object.keys(authEnv).length === 0 ? {} : { env: authEnv };
  // Shallow checkouts (e.g. default actions/checkout fetch-depth: 1) produce incomplete git bundles that fail to unpack.
  const shallow = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "rev-parse", "--is-shallow-repository"], { cwd });
  if (shallow.code === 0 && shallow.stdout.trim() === "true") {
    const unshallowed = await gitTry(
      [...ORCHESTRATOR_GIT_FLAGS, "fetch", "--quiet", "--no-tags", "--no-auto-maintenance", "--unshallow", "origin"],
      { cwd, ...authOpts },
    );
    if (unshallowed.code !== 0) {
      return {
        ok: false,
        reason: `Failed to unshallow checkout before creating base bundle: ${unshallowed.stderr.trim() || "git fetch --unshallow failed"}.`,
      };
    }
  }
  const hasBase = async (): Promise<boolean> =>
    (await gitTry([...ORCHESTRATOR_GIT_FLAGS, "cat-file", "-e", `${baseSha}^{commit}`], { cwd })).code === 0;
  if (!(await hasBase())) {
    const fetched = await gitTry(
      [...ORCHESTRATOR_GIT_FLAGS, "fetch", "--quiet", "--no-tags", "--no-auto-maintenance", "origin", `refs/heads/${baseBranch}`],
      { cwd, ...authOpts },
    );
    if (!(await hasBase())) {
      return {
        ok: false,
        reason: `The verified base commit ${baseSha} of "${baseBranch}" is not on origin (${fetched.stderr.trim() || "fetch did not return it"}).`,
      };
    }
  }
  const ref = `refs/heads/${baseBranch}`;
  const checkedOut = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "symbolic-ref", "--quiet", "HEAD"], { cwd });
  if (checkedOut.code === 0 && checkedOut.stdout.trim() === ref) {
    const head = await readHeadSha(cwd);
    if (head !== baseSha) {
      return { ok: false, reason: `The checked-out "${baseBranch}" is at ${head}, not the verified base ${baseSha}.` };
    }
  } else {
    const pinned = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "update-ref", ref, baseSha], { cwd });
    if (pinned.code !== 0) return { ok: false, reason: `Could not point ${ref} at ${baseSha}: ${pinned.stderr.trim()}` };
  }
  const bundled = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "bundle", "create", bundlePath, ref], { cwd });
  return bundled.code === 0
    ? { ok: true }
    : { ok: false, reason: `Failed to create base git bundle for Engineer: ${bundled.stderr.trim()}` };
};

const failStage = (reason: string): CliResult => ({ exitCode: 1, stdout: errorCommand(reason), stderr: "" });

/** The queue policy with this run's review App. Plan & Claim and Drain must judge approvals alike. */
const deliveryQueuePolicy = (config: ResolvedRunnerConfig, env: HostEnv): QueuePolicy => {
  const checkName = actionInput(env, "check-name");
  return queuePolicyFromConfig(config, {
    approval: {
      appSlug: actionInput(env, "review-app") ?? null,
      ...(checkName !== undefined ? { checkName } : {}),
      missingAppHint: "set the review-app input in your delivery workflow",
    },
  });
};

/** The chosen ticket, from the queue preview or from the stack rules. */
type PlannedTicket = Pick<NextCandidate, "id" | "displayId"> & {
  readonly action: { readonly kind: "start"; readonly base: BaseRef } | Extract<QueueAction, { readonly kind: "repair" }>;
};

const runPlanClaimStage = async ({ cwd, env, fetchFn }: ActionContext): Promise<CliResult> => {
  const mode = parseMode(actionInput(env, "mode"));
  const simulatedReview = parseSimulatedReview(actionInput(env, "simulated-review"), mode);
  const configPath = actionInput(env, "config-path");
  const ticketInput = actionInput(env, "ticket");
  const defaultBranch = actionInput(env, "default-branch") ?? "main";
  const artifactDir = actionInput(env, "artifact-dir");
  const repoOverride = actionInput(env, "repo");

  const loadedConfig = loadRunnerConfig({
    rootDir: cwd,
    allowMissingDefaults: configPath === undefined,
    ...(configPath !== undefined ? { configPath } : {}),
  });
  if (!loadedConfig.ok) {
    const lines = loadedConfig.issues.map((i) => `[${i.code}] ${i.path || "<root>"}: ${i.message}`);
    return { exitCode: 1, stdout: errorCommand(lines.join("; ")), stderr: `${lines.join("\n")}\n` };
  }
  const { config } = loadedConfig;
  const workflowAllowUnprotected = actionInput(env, "allow-unprotected-default-branch") === "true";
  const allowUnprotectedDefaultBranch = allowsUnprotectedDefaultBranchInCi(config, workflowAllowUnprotected);
  const partialUnprotectedOptOut = config.allowUnprotectedDefaultBranch !== workflowAllowUnprotected;

  const problems = validatePlanClaimContext({
    mode,
    env,
    defaultBranch,
    allowUnprotectedDefaultBranch,
    registry: config.registry,
  });
  if (problems.length > 0) {
    if (
      partialUnprotectedOptOut &&
      problems.some((problem) => problem.includes("GITHUB_REF_PROTECTED=true"))
    ) {
      problems.push(
        "Opting out of default-branch protection in CI requires BOTH allowUnprotectedDefaultBranch: true in config AND allow-unprotected-default-branch: true on the workflow call.",
      );
    }
    return { exitCode: 1, stdout: errorCommand(problems.join(" ")), stderr: `${problems.join("\n")}\n` };
  }

  const drainCount = parseDrainCount(actionInput(env, DRAIN_COUNT_INPUT));
  if (!drainCount.ok) return { exitCode: 1, stdout: errorCommand(drainCount.reason), stderr: "" };
  const wantsDrain = drainsQueue(config, actionInput(env, "stack-drain") === "true");
  const drains = wantsDrain && trackerSupportsCiDrain(config.tracker.type);
  const missesInput = !wantsDrain && drainsQueue(config, true);
  const drainWarning =
    wantsDrain && !drains
      ? annotationCommand("warning", `stack.autoDrain works in GitHub Actions only with tracker.type "github-issues" or "linear", so this run delivers one ticket.`)
      : missesInput
        ? annotationCommand("warning", "stack.autoDrain is on, but the delivery workflow was not given stack-drain: true, so this run delivers one ticket. See docs/native-stacks.md.")
        : "";
  if (drainCount.count !== null) {
    // Refused before anything is claimed, so a miswired follow-up run can never start another one.
    const problem = followUpProblem({ count: drainCount.count, limit: ticketLimitOf(config), live: mode === "live", drains });
    if (problem !== null) return failStage(`Refused Plan & Claim: this run continues a stack drain, but ${problem}`);
  }

  const topology = planProviderTopology(config);
  const fixCycleLimit = fixCycleLimitWarning(topology, config.maxFixCycles);
  const fixCycleNotice = fixCycleLimit === undefined ? "" : annotationCommand("warning", fixCycleLimit);
  const skills = loadBundledSkills();
  const policyDigest = computePolicyDigest({
    config,
    checkCommand: config.checks.command ?? "true",
    skillsCommit: skills.commit,
  });
  const knownRepo = repoOverride ?? env.GITHUB_REPOSITORY ?? "";
  const repositoryId = knownRepo === "" ? "example-org/example-repo" : knownRepo;
  const runId = env.GITHUB_RUN_ID ?? `plan-${String(Date.now())}`;

  if (mode === "simulated") {
    const ticketId = ticketInput ?? SIMULATED_ISSUE_ID;
    const baseSha = await readHeadSha(cwd);
    const plan: DeliveryPlanRecord = {
      schemaVersion: DELIVERY_PLAN_SCHEMA_VERSION,
      mode: "simulated",
      repositoryId,
      defaultBranch,
      runId,
      shouldRun: true,
      ticketId,
      displayId: formatTicketId(ticketId),
      branch: factoryBranch(ticketId),
      baseBranch: defaultBranch,
      baseSha,
      policyDigest,
      ...(configPath !== undefined ? { configPath } : {}),
      providerTopology: topology,
      stackMode: config.stack.mode,
      autoDrain: config.stack.autoDrain,
      simulatedReview,
    };
    const planPath = artifactDir !== undefined ? join(resolve(cwd, artifactDir), "delivery-plan.json") : undefined;
    if (planPath !== undefined) {
      writeJsonFile(planPath, plan);
      writeConfigSnapshot(resolve(planPath, ".."), loadedConfig.sourcePath);
    }
    writeOutputs(env, planOutputs(plan, config, drains, planPath));
    return { exitCode: 0, stdout: `${fixCycleNotice}${drainWarning}${JSON.stringify(plan, null, 2)}\n`, stderr: "" };
  }

  // Live Plan & Claim: verify protected default branch, queue eligibility, and claim ticket with read + issues:write token only.
  const token = (env.GITHUB_TOKEN ?? env.GH_TOKEN ?? "").trim();
  if (config.tracker.type !== "local-markdown") {
    // Without runner PRs a run could claim a ticket twice or build on the wrong base, so it must not start.
    if (token === "") return failStage("Missing short-lived GitHub App token for Plan & Claim.");
    if (knownRepo === "") return failStage("Missing repository slug for Plan & Claim: set the repo input or GITHUB_REPOSITORY.");
  }
  const unprotectedReasons: string[] = [];
  let autoMergeWarning = "";
  if (allowUnprotectedDefaultBranch && env.GITHUB_ACTIONS === "true" && env.GITHUB_REF_PROTECTED !== "true") {
    unprotectedReasons.push(
      `GITHUB_REF_PROTECTED is "${env.GITHUB_REF_PROTECTED ?? "(unset)"}" for "refs/heads/${defaultBranch}".`,
    );
  }
  if (config.tracker.type === "github-issues" || config.tracker.type === "linear") {
    const repo = parseRepositorySlug(repositoryId);
    const protection = await readGitHubBranchProtection({
      repo,
      get: createGitHubReadOnlyTransport(token, fetchFn),
    });
    const reportedDefaultBranch =
      protection.kind === "checked"
        ? protection.defaultBranch
        : protection.kind === "unreadable"
          ? protection.defaultBranch
          : undefined;
    if (reportedDefaultBranch !== undefined && reportedDefaultBranch !== defaultBranch) {
      return failStage(
        `Refused Plan & Claim: repository default branch "${reportedDefaultBranch}" does not match default-branch input "${defaultBranch}".`,
      );
    }
    // The same rules `doctor` enforces: required human review, no force pushes, deletions, bypasses, or auto-merge.
    const protectionFindings = evaluateBranchProtection(protection, { allowUnprotectedDefaultBranch });
    const failures = protectionFindings.filter((finding) => finding.status === "fail");
    if (failures.length > 0) {
      const partialHint =
        partialUnprotectedOptOut && isOptOutEligibleBranchProtectionFailure(protection)
          ? " Opting out of default-branch protection in CI requires BOTH allowUnprotectedDefaultBranch: true in config AND allow-unprotected-default-branch: true on the workflow call."
          : "";
      const detail = `${failures.map((finding) => finding.message).join(" ")}${partialHint}`;
      return {
        exitCode: 1,
        stdout: errorCommand(`Refused Plan & Claim: the default branch is not protected well enough. ${detail}`),
        stderr: `${failures.map((finding) => `[${finding.code}] ${finding.message}`).join("\n")}\n`,
      };
    }
    if (allowUnprotectedDefaultBranch) {
      for (const finding of protectionFindings) {
        if (finding.status === "warn" && finding.code !== "DOCTOR_BRANCH_PROTECTION_STALE_REVIEWS") {
          unprotectedReasons.push(finding.message);
        }
      }
    } else {
      const unverifiable = protectionFindings.find((finding) => finding.code === "DOCTOR_AUTO_MERGE_UNVERIFIABLE");
      if (unverifiable !== undefined) {
        autoMergeWarning = annotationCommand("warning", unverifiable.message);
      }
    }
  }
  let unprotectedWarning = autoMergeWarning;
  if (unprotectedReasons.length > 0) {
    const formatted = formatUnprotectedBranchWarning({
      defaultBranch,
      repositoryId,
      stageLabel: "Plan & Claim",
      reasons: unprotectedReasons,
      secrets: secretValuesFrom(env),
    });
    unprotectedWarning = `${formatted.annotation}${autoMergeWarning}`;
    writeRunSummary(formatted.markdown, { env });
  }

  const policy = deliveryQueuePolicy(config, env);
  const tracker = createTrackerFromConfig({
    config,
    cwd,
    env,
    policy,
    repo: repositoryId,
    defaultBranch: async () => {
      const sha = await readHeadSha(cwd);
      return sha === "0".repeat(40)
        ? missing("could not resolve default branch SHA")
        : loaded({ name: defaultBranch, sha });
    },
    ...(fetchFn !== undefined ? { fetchFn } : {}),
  });
  const readOptions = {
    explicitTicketId: ticketInput ?? null,
    policy,
  };
  const { snapshot } = await reconcileLinearSnapshot({
    snapshot: await tracker.readQueueSnapshot(readOptions),
    tracker,
    target: tracker,
    readOptions,
    doneLabel: resolveDoneLabel(config.tracker),
  });
  const stackPlan: StackPlan | null = drains
    ? await planStackWork({
        cwd,
        token,
        repo: repositoryId,
        config,
        policy,
        policyDigest,
        runId,
        snapshot,
        tracker,
        followUp: drainCount.count !== null,
        ...(fetchFn !== undefined ? { fetchFn } : {}),
      })
    : null;
  const queuePreview = previewQueue(snapshot);
  // A drain picks by the stack rules, which can choose or leave out a ticket that this preview would not.
  const preview =
    stackPlan?.kind === "none" ? { ...queuePreview, next: null, nextReason: stackPlan.reason } : queuePreview;
  const stackWork = stackPlan?.kind === "work" ? stackPlan : null;
  const selected: PlannedTicket | null =
    stackWork === null ? preview.next : { ...stackWork.work.ticket, action: { kind: "start", base: stackWork.work.base } };
  if (selected === null) {
    const summary = describeSkippedPlanClaim({
      preview,
      secrets: secretValuesFrom(env),
    });
    const plan: DeliveryPlanRecord = {
      schemaVersion: DELIVERY_PLAN_SCHEMA_VERSION,
      mode: "live",
      repositoryId,
      defaultBranch,
      runId,
      shouldRun: false,
      skipReason: summary.skipReason,
      policyDigest,
      ...(configPath !== undefined ? { configPath } : {}),
      providerTopology: topology,
      stackMode: config.stack.mode,
      autoDrain: config.stack.autoDrain,
    };
    const planPath = artifactDir !== undefined ? join(resolve(cwd, artifactDir), "delivery-plan.json") : undefined;
    if (planPath !== undefined) {
      writeJsonFile(planPath, plan);
      writeConfigSnapshot(resolve(planPath, ".."), loadedConfig.sourcePath);
    }
    writeOutputs(env, planOutputs(plan, config, drains, planPath));
    writeRunSummary(summary.markdown, { env });
    const notice = summary.warning === undefined ? "" : annotationCommand("warning", summary.warning);
    return { exitCode: 0, stdout: `${unprotectedWarning}${drainWarning}${notice}${JSON.stringify(plan, null, 2)}\n`, stderr: "" };
  }

  const selectedTicket = stackWork?.work.ticket ?? snapshot.tickets.find((t) => t.id === selected.id);
  let loadedParent: ParentSpec | null = null;
  if (selectedTicket !== undefined && selectedTicket.parentId !== null) {
    const parent = await tracker.readParentSpec(selectedTicket.parentId);
    const parentValidation = validateParentSpecification(parent);
    if (!parentValidation.ok) {
      return {
        exitCode: 1,
        stdout: errorCommand(`Refused Plan & Claim: ${parentValidation.reason}`),
        stderr: "",
      };
    }
    loadedParent = parent;
  }
  const comments = await tracker.readComments(selected.id);

  const branch =
    selected.action.kind === "repair"
      ? selected.action.branch
      : factoryBranch(selected.id, policy.branchPrefix);
  const defaultBranchRef =
    snapshot.defaultBranch.status === "loaded"
      ? snapshot.defaultBranch.value
      : { name: defaultBranch, sha: await readHeadSha(cwd) };
  const baseBranch =
    selected.action.kind === "start" ? selected.action.base.branch : defaultBranchRef.name;
  const baseSha =
    selected.action.kind === "start" ? selected.action.base.sha : defaultBranchRef.sha;
  const plan: DeliveryPlanRecord = {
    schemaVersion: DELIVERY_PLAN_SCHEMA_VERSION,
    mode: "live",
    repositoryId,
    defaultBranch,
    runId,
    shouldRun: true,
    ticketId: selected.id,
    displayId: selected.displayId,
    branch,
    baseBranch,
    baseSha,
    policyDigest,
    ...(configPath !== undefined ? { configPath } : {}),
    providerTopology: topology,
    stackMode: config.stack.mode,
    autoDrain: config.stack.autoDrain,
    ...(stackWork === null ? {} : { stackWork: stackWork.planned }),
  };

  let planPath: string | undefined;
  if (artifactDir !== undefined) {
    const outDir = resolve(cwd, artifactDir);
    mkdirSync(outDir, { recursive: true });
    planPath = join(outDir, "delivery-plan.json");
    writeJsonFile(planPath, plan);
    writeConfigSnapshot(outDir, loadedConfig.sourcePath);
    if (selectedTicket !== undefined) {
      const ticketContext: TicketContextRecord = {
        schemaVersion: DELIVERY_PLAN_SCHEMA_VERSION,
        ticket: {
          id: selectedTicket.id,
          displayId: selectedTicket.displayId,
          title: selectedTicket.title,
          body: selectedTicket.body,
          ...(selectedTicket.url === undefined ? {} : { url: selectedTicket.url }),
          state: selectedTicket.state,
          labels: selectedTicket.labels,
          parentId: selectedTicket.parentId,
        },
        comments,
        parent: loadedParent,
        defaultBranch: defaultBranchRef,
      };
      writeJsonFile(join(outDir, "ticket-context.json"), ticketContext);
    }
    // Export a git bundle of the verified base commit so Engineer runs with ZERO GitHub credentials.
    const bundled = await createBaseBundle({ cwd, bundlePath: join(outDir, "repo-base.bundle"), baseBranch, baseSha, token });
    if (!bundled.ok) {
      return { exitCode: 1, stdout: errorCommand(bundled.reason), stderr: "" };
    }
    // Work on an existing branch starts from its commits, at the stage the stack rules chose.
    if (stackWork?.planned.headSha != null) {
      const started = await exportStartingBranch({ cwd, branch, headSha: stackWork.planned.headSha, outDir });
      if (!started.ok) return { exitCode: 1, stdout: errorCommand(started.reason), stderr: "" };
      if (stackWork.seed !== null) writeJsonFile(join(outDir, "checkpoint.json"), stackWork.seed);
    }
  }

  // Claim last: if anything above fails, the ticket stays unclaimed and the queue stays free.
  await tracker.setStage(selected.id, "implementing");
  writeOutputs(env, planOutputs(plan, config, drains, planPath));
  const passedOver = [...(stackWork?.refused.values() ?? [])].map((reason) => annotationCommand("warning", `Passed over ${reason}`)).join("");
  return { exitCode: 0, stdout: `${unprotectedWarning}${fixCycleNotice}${drainWarning}${passedOver}${JSON.stringify(plan, null, 2)}\n`, stderr: "" };
};

/** Fix cycles the earlier jobs made, read from the checkpoint they left in the artifact. */
const readPriorFixCycles = (cwd: string, artifactDir: string | undefined): number => {
  if (artifactDir === undefined) return 0;
  const path = join(resolve(cwd, artifactDir), "checkpoint.json");
  if (!existsSync(path)) return 0;
  const parsed = parseCheckpointRecord(JSON.parse(readFileSync(path, "utf8")) as unknown);
  return parsed.ok ? (parsed.record.reviewState?.fixCyclesRun ?? 0) : 0;
};

/**
 * Runs one Engineer job of a simulated delivery whose reviewer never approves.
 * Each job starts from a fresh temporary repository, so it first replays the
 * earlier roles to reach the state a live job would load from its artifact.
 */
const runRejectedSimulation = async (
  factory: SimulatedFactory,
  ticketId: string,
  roleScope: EngineerRoleScope,
  priorFixCycles: number,
): Promise<RunTicketResult> => {
  const runScope = (scope: EngineerRoleScope, priorCycles = 0): Promise<RunTicketResult> =>
    factory.run({ ticketId, behaviour: "complete", reviewerBehaviour: "exhaust-fixes", roleScope: scope, priorFixCycles: priorCycles });

  if (roleScope === "all" || roleScope === "pr-writer") return runScope("all");

  let result = await runScope("implement");
  if (roleScope === "implement") return result;
  const replay: { readonly role: "review" | "fix"; readonly after: number }[] = [];
  for (let after = 0; after < priorFixCycles; after += 1) replay.push({ role: "review", after }, { role: "fix", after });
  replay.push({ role: "review", after: priorFixCycles });
  if (roleScope === "fix") replay.push({ role: "fix", after: priorFixCycles });
  for (const { role, after } of replay) {
    if (result.outcome === "refused" || result.outcome === "blocked") break;
    // The previous role left its stage label on the practice ticket, which would stop the next one selecting it.
    await factory.tracker.setStage(ticketId, null);
    result = await runScope(role, after);
  }
  return result;
};

const runEngineerStage = async ({ cwd, env, writeLog }: ActionContext): Promise<CliResult> => {
  const mode = parseMode(actionInput(env, "mode"));
  const provider = parseProvider(actionInput(env, "provider"));
  const roleScope = parseRoleScope(actionInput(env, "role-scope"));
  const configPath = actionInput(env, "config-path");
  const ticketInput = actionInput(env, "ticket");
  const planPath = actionInput(env, "plan-path");
  const artifactDir = actionInput(env, "artifact-dir");
  const diagnosticsDir = actionInput(env, "diagnostics-dir");

  const loadedConfig = loadStageConfig(cwd, configPath, artifactDir);
  if (!loadedConfig.ok) return loadedConfig.result;
  const { config } = loadedConfig;

  const envFilePath = join(cwd, ".sandcastle", ".env");
  const sandboxEnvFile = existsSync(envFilePath) ? readFileSync(envFilePath, "utf8") : undefined;
  const problems = validateEngineerContext({
    mode,
    env,
    ...(provider !== undefined ? { provider } : {}),
    sandboxEnvFile,
    registry: config.registry,
  });
  if (problems.length > 0) {
    return { exitCode: 1, stdout: errorCommand(problems.join(" ")), stderr: `${problems.join("\n")}\n` };
  }

  let plan: DeliveryPlanRecord | undefined;
  if (planPath !== undefined) {
    const resolvedPlan = resolve(cwd, planPath);
    if (!existsSync(resolvedPlan)) {
      return { exitCode: 1, stdout: errorCommand(`Delivery plan not found at "${resolvedPlan}".`), stderr: "" };
    }
    const parsed = parseDeliveryPlan(JSON.parse(readFileSync(resolvedPlan, "utf8")) as unknown);
    if (!parsed.ok) {
      return { exitCode: 1, stdout: errorCommand(`Invalid delivery plan: ${parsed.reason}`), stderr: "" };
    }
    plan = parsed.plan;
  }

  if (mode === "simulated") {
    const factory = await createSimulatedFactory({
      config,
      enablePublishReport: false,
      ...(plan !== undefined ? { repo: plan.repositoryId } : {}),
    });
    try {
      const ticketId = ticketInput ?? plan?.ticketId ?? SIMULATED_ISSUE_ID;
      const result =
        plan?.simulatedReview === "reject"
          ? await runRejectedSimulation(factory, ticketId, roleScope, readPriorFixCycles(cwd, artifactDir))
          : await factory.run({
              ticketId,
              behaviour: "complete",
              reviewerBehaviour: "approve-first",
              stopAfterVerify: roleScope === "implement",
              stopAfterReview: roleScope === "review",
              // Publish runs in its own job, so the engineer stops once the PR copy is written.
              stopAfterPrCopy: roleScope === "all" || roleScope === "pr-writer",
            });

      const approved = result.outcome === "approved" || result.outcome === "published";
      let checkpointPath = "";
      if (artifactDir !== undefined) {
        const outDir = resolve(cwd, artifactDir);
        mkdirSync(outDir, { recursive: true });
        const checkpoint = result.outcome !== "refused" ? result.checkpoint : undefined;
        if (checkpoint !== undefined) {
          checkpointPath = join(outDir, "checkpoint.json");
          writeJsonFile(checkpointPath, checkpoint);
        }
        writeJsonFile(join(outDir, "check-evidence.json"), {
          outcome: result.outcome,
          roleScope,
          provider: provider ?? plan?.providerTopology.singleProvider ?? config.roles.implement.harness,
        });
        const review = "review" in result ? result.review : undefined;
        if (review !== undefined) {
          writeJsonFile(join(outDir, "review-record.json"), review);
        }
        writeFileSync(
          join(outDir, "candidate.diff"),
          `# Simulated candidate diff (${result.displayId}, outcome: ${result.outcome})\n`,
          "utf8",
        );
      }

      writeOutputs(env, {
        outcome: result.outcome,
        approved: approved ? "true" : "false",
        needs_fix: result.outcome === "needs-fix" ? "true" : "false",
        checkpoint_path: checkpointPath,
        failure_kind: engineerFailureKind(result),
      });

      const redactList = [...secretValuesFrom(env), ...Object.values(dummyHostEnvForConfig(config))];
      return finishEngineerJob({ result, roleScope, env, secrets: redactList });
    } finally {
      factory.cleanup();
    }
  }

  return runLiveEngineer({
    cwd,
    env,
    config,
    plan,
    roleScope,
    ...(provider !== undefined ? { provider } : {}),
    ...(artifactDir !== undefined ? { artifactDir } : {}),
    ...(diagnosticsDir !== undefined ? { diagnosticsDir } : {}),
    ...(writeLog !== undefined ? { writeLog } : {}),
    writeOutputs: (outputs) => {
      writeOutputs(env, outputs);
    },
  });
};

const runPublishStage = async ({ cwd, env, fetchFn, gitRemoteUrl }: ActionContext): Promise<CliResult> => {
  const mode = parseMode(actionInput(env, "mode"));
  const configPath = actionInput(env, "config-path");
  const checkpointInput = actionInput(env, "checkpoint-path");
  const planInput = actionInput(env, "plan-path");
  const artifactDir = actionInput(env, "artifact-dir");
  const repo = actionInput(env, "repo");

  // Prefer the trusted Plan & Claim directory (from `plan-path`) for config snapshot verification when provided.
  const trustedPlanDir = planInput !== undefined ? dirname(resolve(cwd, planInput)) : undefined;
  const loadedConfig = loadStageConfig(cwd, configPath, trustedPlanDir ?? artifactDir);
  if (!loadedConfig.ok) return loadedConfig.result;
  const { config } = loadedConfig;

  const problems = validatePublishContext({ env, registry: config.registry });
  if (problems.length > 0) {
    return { exitCode: 1, stdout: errorCommand(problems.join(" ")), stderr: `${problems.join("\n")}\n` };
  }

  const resolvedCheckpoint =
    checkpointInput !== undefined
      ? resolve(cwd, checkpointInput)
      : artifactDir !== undefined
        ? join(resolve(cwd, artifactDir), "checkpoint.json")
        : undefined;

  if (mode === "simulated") {
    let record: CheckpointRecord | undefined;
    if (resolvedCheckpoint !== undefined && existsSync(resolvedCheckpoint)) {
      const parsed = parseCheckpointRecord(JSON.parse(readFileSync(resolvedCheckpoint, "utf8")) as unknown);
      if (!parsed.ok) {
        return { exitCode: 1, stdout: errorCommand(`Invalid checkpoint: ${parsed.reason}`), stderr: "" };
      }
      record = parsed.record;
    }
    writeOutputs(env, {
      published: "true",
      pr_number: String(record?.publicationState?.prNumber ?? 0),
      pr_url: record?.publicationState?.prUrl ?? "",
      outcome: "simulated-published",
    });
    return {
      exitCode: 0,
      stdout: `Simulated publish verified${record !== undefined ? ` for ${record.branch}` : ""}.\n`,
      stderr: "",
    };
  }

  if (resolvedCheckpoint === undefined) {
    return { exitCode: 1, stdout: errorCommand("Missing checkpoint-path or artifact-dir for Publish stage."), stderr: "" };
  }
  if (!existsSync(resolvedCheckpoint)) {
    return { exitCode: 1, stdout: errorCommand(`Checkpoint file not found at "${resolvedCheckpoint}".`), stderr: "" };
  }

  let parsedCheckpoint: ReturnType<typeof parseCheckpointRecord>;
  try {
    parsedCheckpoint = parseCheckpointRecord(JSON.parse(readFileSync(resolvedCheckpoint, "utf8")) as unknown);
  } catch (error) {
    return {
      exitCode: 1,
      stdout: errorCommand(`Invalid JSON in checkpoint: ${error instanceof Error ? error.message : String(error)}`),
      stderr: "",
    };
  }
  if (!parsedCheckpoint.ok) {
    return { exitCode: 1, stdout: errorCommand(`Invalid checkpoint: ${parsedCheckpoint.reason}`), stderr: "" };
  }
  const checkpoint = parsedCheckpoint.record;
  const approval = checkpoint.reviewState?.approvedEvidence;
  if (approval === undefined || checkpoint.prCopyState === undefined || checkpoint.headSha === null) {
    const message = "Checkpoint does not contain approved review evidence, PR copy, and a valid headSha.";
    writeOutputs(env, { published: "false", pr_number: "", pr_url: "", outcome: "invalid-approval" });
    return { exitCode: 1, stdout: errorCommand(message), stderr: `${message}\n` };
  }

  const resolvedArtifactDir = artifactDir !== undefined ? resolve(cwd, artifactDir) : dirname(resolvedCheckpoint);
  const planFile =
    planInput !== undefined ? resolve(cwd, planInput) : join(resolvedArtifactDir, "delivery-plan.json");
  if (!existsSync(planFile)) {
    const message = `Missing delivery-plan.json at "${planFile}". Publish requires the planned base commit from Plan & Claim.`;
    writeOutputs(env, { published: "false", pr_number: "", pr_url: "", outcome: "missing-plan" });
    return { exitCode: 1, stdout: errorCommand(message), stderr: `${message}\n` };
  }

  let parsedPlan: ReturnType<typeof parseDeliveryPlan>;
  try {
    parsedPlan = parseDeliveryPlan(JSON.parse(readFileSync(planFile, "utf8")) as unknown);
  } catch (error) {
    const message = `Invalid JSON in delivery plan: ${error instanceof Error ? error.message : String(error)}`;
    writeOutputs(env, { published: "false", pr_number: "", pr_url: "", outcome: "invalid-plan" });
    return { exitCode: 1, stdout: errorCommand(message), stderr: `${message}\n` };
  }
  if (!parsedPlan.ok) {
    writeOutputs(env, { published: "false", pr_number: "", pr_url: "", outcome: "invalid-plan" });
    return { exitCode: 1, stdout: errorCommand(`Invalid delivery plan: ${parsedPlan.reason}`), stderr: "" };
  }
  const plan = parsedPlan.plan;
  if (!plan.shouldRun || plan.baseBranch === undefined || plan.baseSha === undefined || plan.branch === undefined || plan.ticketId === undefined) {
    writeOutputs(env, { published: "false", pr_number: "", pr_url: "", outcome: "invalid-plan" });
    return { exitCode: 1, stdout: errorCommand("Delivery plan is incomplete for Publish stage."), stderr: "" };
  }
  if (
    plan.repositoryId.toLowerCase() !== checkpoint.repositoryId.toLowerCase() ||
    plan.ticketId !== checkpoint.ticketId ||
    plan.branch !== checkpoint.branch ||
    plan.baseBranch !== checkpoint.baseBranch ||
    plan.baseSha !== checkpoint.baseSha ||
    (plan.policyDigest !== undefined && plan.policyDigest !== checkpoint.policyDigest)
  ) {
    const message = "Checkpoint does not match the planned ticket, branch, base commit, or policy digest.";
    writeOutputs(env, { published: "false", pr_number: "", pr_url: "", outcome: "plan-mismatch" });
    return { exitCode: 1, stdout: errorCommand(message), stderr: `${message}\n` };
  }
  const plannedBaseBranch = plan.baseBranch;
  const plannedBaseSha = plan.baseSha;
  const defaultBranch = plan.defaultBranch;

  const approvalCheck = validateReviewApproval(approval, {
    baseBranch: plannedBaseBranch,
    baseSha: plannedBaseSha,
    headSha: checkpoint.headSha,
    policyDigest: checkpoint.policyDigest,
  });
  if (!approvalCheck.valid) {
    writeOutputs(env, { published: "false", pr_number: "", pr_url: "", outcome: approvalCheck.reasonCode });
    return { exitCode: 1, stdout: errorCommand(approvalCheck.detail), stderr: `${approvalCheck.detail}\n` };
  }

  const targetRepo = repo ?? env.GITHUB_REPOSITORY ?? checkpoint.repositoryId;
  const serverUrl = (env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "");
  const remoteUrl = gitRemoteUrl ?? `${serverUrl}/${targetRepo}.git`;
  const publishToken = (env.GITHUB_PUBLISH_TOKEN ?? env.GITHUB_TOKEN ?? "").trim();
  if (gitRemoteUrl === undefined && publishToken === "") {
    const message = "Missing GitHub publish token: set GITHUB_PUBLISH_TOKEN (or GITHUB_TOKEN).";
    writeOutputs(env, { published: "false", pr_number: "", pr_url: "", outcome: "publish-api-error" });
    return { exitCode: 1, stdout: errorCommand(message), stderr: `${message}\n` };
  }

  // Import candidate.bundle, verify it descends from the planned base commit, and push non-force before opening the PR.
  const bundlePath = join(resolvedArtifactDir, "candidate.bundle");
  const trustedBaseBundlePath = join(dirname(planFile), "repo-base.bundle");
  const fallbackBaseBundlePath = join(resolvedArtifactDir, "repo-base.bundle");
  const baseBundlePath = existsSync(trustedBaseBundlePath)
    ? trustedBaseBundlePath
    : existsSync(fallbackBaseBundlePath)
      ? fallbackBaseBundlePath
      : undefined;
  const pushed = await importAndPushCandidateBundle({
    bundlePath,
    ...(baseBundlePath !== undefined ? { baseBundlePath } : {}),
    branch: checkpoint.branch,
    baseBranch: plannedBaseBranch,
    baseSha: plannedBaseSha,
    defaultBranch,
    expectedHeadSha: checkpoint.headSha,
    remoteUrl,
    ...(publishToken === "" ? {} : { token: publishToken }),
    saveHead: config.stack.mode === "github-native",
  });
  if (!pushed.ok) {
    writeOutputs(env, { published: "false", pr_number: "", pr_url: "", outcome: pushed.code });
    return { exitCode: 1, stdout: errorCommand(pushed.reason), stderr: `${pushed.reason}\n` };
  }

  const result = await runPublishCommand(
    ["--checkpoint", resolvedCheckpoint, ...optionalFlag("--repo", repo), "--json"],
    { cwd, env, config, ...(fetchFn !== undefined ? { fetchFn } : {}) },
  );
  if (result.exitCode !== 0) {
    return {
      exitCode: result.exitCode,
      stdout: errorCommand(result.stderr.trim() || result.stdout.trim() || "Publish stage failed."),
      stderr: result.stderr,
    };
  }

  const warning =
    pushed.saveHeadProblem === undefined
      ? ""
      : annotationCommand(
          "warning",
          `The pull request was published, but its head could not be saved. If GitHub rebases this branch after a merge, a person will have to hand the ticket back. ${pushed.saveHeadProblem}`,
        );
  const payload = JSON.parse(result.stdout) as {
    readonly ok: boolean;
    readonly action?: string;
    readonly pull?: { readonly number: number; readonly url: string };
  };
  writeOutputs(env, {
    published: payload.ok ? "true" : "false",
    pr_number: payload.pull !== undefined ? String(payload.pull.number) : "",
    pr_url: payload.pull?.url ?? "",
    outcome: payload.action ?? "published",
  });
  return { ...result, stdout: `${warning}${result.stdout}` };
};

const runReportStage = async ({ cwd, env, fetchFn }: ActionContext): Promise<CliResult> => {
  const mode = parseMode(actionInput(env, "mode"));
  const configPath = actionInput(env, "config-path");
  const checkpointInput = actionInput(env, "checkpoint-path");
  const artifactDir = actionInput(env, "artifact-dir");
  const repo = actionInput(env, "repo");
  const pr = actionInput(env, "pr");
  const checkName = actionInput(env, "check-name");

  const loadedConfig = loadStageConfig(cwd, configPath, artifactDir);
  if (!loadedConfig.ok) return loadedConfig.result;

  const problems = validateReportContext({ env, registry: loadedConfig.config.registry });
  if (problems.length > 0) {
    return { exitCode: 1, stdout: errorCommand(problems.join(" ")), stderr: `${problems.join("\n")}\n` };
  }

  const resolvedCheckpoint =
    checkpointInput !== undefined
      ? resolve(cwd, checkpointInput)
      : artifactDir !== undefined
        ? join(resolve(cwd, artifactDir), "checkpoint.json")
        : undefined;

  if (mode === "simulated") {
    if (resolvedCheckpoint !== undefined && existsSync(resolvedCheckpoint)) {
      const parsed = parseCheckpointRecord(JSON.parse(readFileSync(resolvedCheckpoint, "utf8")) as unknown);
      if (!parsed.ok) {
        return { exitCode: 1, stdout: errorCommand(`Invalid checkpoint: ${parsed.reason}`), stderr: "" };
      }
    }
    writeOutputs(env, { outcome: "simulated-reported" });
    return { exitCode: 0, stdout: "Simulated independent review check report verified.\n", stderr: "" };
  }

  if (resolvedCheckpoint === undefined) {
    return { exitCode: 1, stdout: errorCommand("Missing checkpoint-path or artifact-dir for Report stage."), stderr: "" };
  }

  const result = await runReportCommand(
    [
      "--checkpoint",
      resolvedCheckpoint,
      ...optionalFlag("--repo", repo),
      ...optionalFlag("--pr", pr),
      ...optionalFlag("--check-name", checkName),
      "--json",
    ],
    { cwd, env, ...(fetchFn !== undefined ? { fetchFn } : {}) },
  );
  if (result.exitCode !== 0) {
    return {
      exitCode: result.exitCode,
      stdout: errorCommand(result.stderr.trim() || result.stdout.trim() || "Report stage failed."),
      stderr: result.stderr,
    };
  }
  writeOutputs(env, { outcome: "reported" });
  return result;
};

const actionsRunUrl = (env: HostEnv, repo: string | undefined): string | undefined => {
  const runId = env.GITHUB_RUN_ID;
  if (repo === undefined || runId === undefined || runId === "") return undefined;
  const serverUrl = (env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "");
  const attempt = env.GITHUB_RUN_ATTEMPT;
  return `${serverUrl}/${repo}/actions/runs/${runId}${attempt === undefined || attempt === "" ? "" : `/attempts/${attempt}`}`;
};

/**
 * Moves the claimed ticket off its active stage once a delivery has ended, so
 * the queue can pick the next one. It reads only Plan & Claim's outputs and
 * GitHub's own job results, never an artifact an Engineer job wrote.
 */
const runSettleStage = async ({ cwd, env, fetchFn }: ActionContext): Promise<CliResult> => {
  const mode = parseMode(actionInput(env, "mode"));
  const ticketId = actionInput(env, "ticket");
  const repo = actionInput(env, "repo") ?? env.GITHUB_REPOSITORY;
  if (ticketId === undefined) {
    return { exitCode: 1, stdout: errorCommand("Missing ticket: Settle Ticket needs the ticket ID from Plan & Claim."), stderr: "" };
  }
  const displayId = /^\d+$/.test(ticketId) ? `#${ticketId}` : ticketId;
  const secrets = secretValuesFrom(env);
  // Until the real values are known, errors name the default labels and the cautious stage.
  let labels = resolveLabelVocabulary();
  let stage: TicketStage = "blocked";
  // A failure here leaves the ticket looking active, which stops the whole queue, so say how to free it.
  const unsettled = (reason: string): string => {
    const label = stageLabelFor(stage, labels);
    return errorCommand(
      `Ticket ${displayId} could not be labelled "${label}". Add "${label}" by hand and remove any other stage label, such as "${labels.implementing}". Until then the queue may refuse every other ticket. Cause: ${reason}`,
    );
  };
  const refuse = (reason: string): CliResult => ({ exitCode: 1, stdout: unsettled(reason), stderr: "" });

  const parsedJobs = parseSettleJobs(actionInput(env, "job-results") ?? "");
  if (!parsedJobs.ok) return refuse(`${parsedJobs.reason}.`);
  const settlement = decideSettlement(parsedJobs.jobs);
  stage = settlement.stage;
  // The Drain job reads these. An unsaved budget has to stop the drain, whatever else happened.
  writeOutputs(env, {
    stage,
    reason: settlement.stage === "awaiting-human" ? "" : settlement.budgetUnsaved === true ? "failed" : settlement.reason,
  });

  let trackerConfig: unknown;
  try {
    trackerConfig = JSON.parse(actionInput(env, "tracker-config") ?? "");
  } catch {
    return refuse("the tracker settings from Plan & Claim are missing or are not valid JSON.");
  }
  const parsedConfig = parseRunnerConfig({ schemaVersion: CONFIG_SCHEMA_VERSION, tracker: trackerConfig });
  if (!parsedConfig.ok) return refuse(parsedConfig.issues.map((issue) => issue.message).join(" "));
  const { config } = parsedConfig;
  labels = resolveLabelVocabulary(config.tracker);
  const label = stageLabelFor(stage, labels);

  const problems = validateSettleContext({ env, registry: config.registry });
  if (problems.length > 0) return refuse(problems.join(" "));

  const branch = parsedJobs.jobs.planClaim.outputs.branch;
  const runUrl = actionsRunUrl(env, repo);
  const handover = (labelError?: string): string | undefined =>
    settlement.stage === "blocked"
      ? renderSettleHandover(settlement, {
          displayId,
          labels,
          secrets,
          ...(typeof branch === "string" && branch !== "" ? { branch } : {}),
          ...(runUrl === undefined ? {} : { runUrl }),
          ...(labelError === undefined ? {} : { labelError }),
        })
      : undefined;

  if (mode === "simulated") {
    writeOutputs(env, { outcome: `simulated-${settlement.stage}` });
    const comment = handover();
    const plan = `Simulated: would label ticket ${displayId} "${label}"${comment === undefined ? " and post no comment" : " and post this comment"}.\n`;
    return { exitCode: 0, stdout: comment === undefined ? plan : `${plan}\n${comment}`, stderr: "" };
  }
  if (config.tracker.type === "local-markdown") {
    writeOutputs(env, { outcome: "skipped" });
    const notice = `Ticket ${displayId} was not updated: local-markdown tickets are files in your checkout, which this job does not have. Set its label to "${label}" in the ticket file.`;
    return { exitCode: 0, stdout: annotationCommand("notice", notice), stderr: "" };
  }

  let tracker: ReturnType<typeof createTrackerFromConfig>;
  try {
    tracker = createTrackerFromConfig({
      config,
      cwd,
      env,
      ...(repo === undefined ? {} : { repo }),
      defaultBranch: () => Promise.resolve(missing("not used to settle a ticket")),
      ...(fetchFn !== undefined ? { fetchFn } : {}),
    });
  } catch (error) {
    return refuse(errorMessage(error));
  }
  let labelError: string | undefined;
  try {
    await tracker.setStage(ticketId, stage);
  } catch (error) {
    labelError = errorMessage(error);
  }

  let stdout = labelError === undefined ? `Labelled ticket ${displayId} "${label}".\n` : unsettled(labelError);
  if (labelError === undefined && settlement.stage === "awaiting-human" && settlement.prUrl !== undefined) {
    try {
      const linked = await tracker.linkPullRequest(ticketId, { url: settlement.prUrl });
      if (linked.linked) {
        stdout += `Attached pull request ${settlement.prUrl} to ticket ${displayId}.\n`;
      }
    } catch (error) {
      stdout += annotationCommand(
        "warning",
        `Ticket ${displayId} moved to "${label}", but attaching pull request ${settlement.prUrl} failed: ${errorMessage(error)}`,
      );
    }
  }
  const comment = handover(labelError);
  if (comment !== undefined) {
    try {
      await tracker.postHandover(ticketId, comment);
      stdout += `Posted a handover comment on ticket ${displayId}.\n`;
    } catch (error) {
      stdout += annotationCommand(
        "warning",
        `Ticket ${displayId} has no comment explaining why it is blocked, because posting it failed: ${errorMessage(error)}`,
      );
    }
  }
  writeOutputs(env, { outcome: labelError === undefined ? settlement.stage : "label-failed" });
  return { exitCode: labelError === undefined ? 0 : 1, stdout, stderr: "" };
};

/**
 * GitHub gives every JavaScript action step (`uses: ./`) an
 * `ACTIONS_RUNTIME_TOKEN` for artifact and cache uploads. The preflight uses
 * neither, and its guard refuses any GitHub credential, so the token is dropped
 * here: before the guard runs and before any child process could inherit it.
 */
const RUNNER_INJECTED_ACTION_TOKENS = ["ACTIONS_RUNTIME_TOKEN"] as const;

const runPreflightStage = async ({ cwd, env }: ActionContext): Promise<CliResult> => {
  for (const name of RUNNER_INJECTED_ACTION_TOKENS) {
    Reflect.deleteProperty(env, name);
  }
  const mode = parseMode(actionInput(env, "mode"));
  const configPath = actionInput(env, "config-path");
  const provider = parseProvider(actionInput(env, "provider"));
  const scenario = actionInput(env, "scenario");
  const check = actionInput(env, "check");
  const confirm = actionInput(env, "confirm");
  const defaultBranch = actionInput(env, "default-branch") ?? "main";
  const allowUnprotectedDefaultBranch = actionInput(env, "allow-unprotected-default-branch") === "true";
  const requireVerifiedModelsRaw = actionInput(env, "require-verified-models");
  const requireVerifiedModels =
    requireVerifiedModelsRaw === undefined ? undefined : requireVerifiedModelsRaw === "true";

  const result = await runPreflightCommand({
    cwd,
    env,
    mode,
    ...(configPath !== undefined ? { configPath } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(scenario !== undefined ? { scenario } : {}),
    ...(check !== undefined ? { check } : {}),
    ...(confirm !== undefined ? { confirmation: confirm } : {}),
    defaultBranch,
    ...(allowUnprotectedDefaultBranch ? { allowUnprotectedDefaultBranch: true } : {}),
    ...(requireVerifiedModels !== undefined ? { requireVerifiedModels } : {}),
  });
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
};

const runSimulateStage = async ({ cwd, env, fetchFn }: ActionContext): Promise<CliResult> => {
  const configPath = actionInput(env, "config-path");
  const scenario = actionInput(env, "scenario");
  const ticket = actionInput(env, "ticket");
  if (scenario !== undefined) {
    return runSimulateCommand(
      ["--scenario", scenario, ...optionalFlag("--config", configPath)],
      { cwd, env },
    );
  }
  return runDeliveryCommand(
    ["--mode", "simulated", ...optionalFlag("--config", configPath), ...optionalFlag("--ticket", ticket)],
    { cwd, env, ...(fetchFn !== undefined ? { fetchFn } : {}) },
  );
};

const runStackStage = async ({ cwd, env, fetchFn }: ActionContext): Promise<CliResult> => {
  const mode = parseMode(actionInput(env, "mode"));
  const configPath = actionInput(env, "config-path");
  const artifactDir = actionInput(env, "artifact-dir");
  const repo = actionInput(env, "repo") ?? env.GITHUB_REPOSITORY;

  const loadedConfig = loadStageConfig(cwd, configPath, artifactDir);
  if (!loadedConfig.ok) return loadedConfig.result;
  const { config } = loadedConfig;

  const problems = validatePublishContext({ env, registry: config.registry });
  if (problems.length > 0) {
    return { exitCode: 1, stdout: errorCommand(problems.join(" ")), stderr: `${problems.join("\n")}\n` };
  }

  if (config.stack.mode !== "github-native") {
    const disabled = { status: "disabled", stackMode: config.stack.mode };
    writeOutputs(env, { outcome: "disabled", stack_mode: config.stack.mode });
    return { exitCode: 0, stdout: `${JSON.stringify(disabled, null, 2)}\n`, stderr: "" };
  }

  if (mode === "simulated") {
    const policy = queuePolicyFromConfig(config);
    const simulatedStacks: NativeStack[] = [];
    const toMember = (num: number) => ({
      number: num,
      state: "open" as const,
      merged: false,
      headRef: factoryBranch(String(num)),
      headSha: "0".repeat(40),
    });
    const registrar: GitHubStackRegistrar = {
      listStacks: () => Promise.resolve([...simulatedStacks]),
      createStack: (pulls) => {
        const created: NativeStack = {
          number: simulatedStacks.length + 1,
          baseRef: "main",
          createdAt: new Date(0).toISOString(),
          pulls: pulls.map(toMember),
        };
        simulatedStacks.push(created);
        return Promise.resolve(created);
      },
      addToStack: (stackNumber, pulls) => {
        const existing = simulatedStacks.find((s) => s.number === stackNumber);
        const updated: NativeStack = {
          number: stackNumber,
          baseRef: existing?.baseRef ?? "main",
          createdAt: existing?.createdAt ?? new Date(0).toISOString(),
          pulls: [...(existing?.pulls ?? []), ...pulls.map(toMember)],
        };
        return Promise.resolve(updated);
      },
    };
    const emptySnapshot: QueueSnapshot = {
      trackerType: config.tracker.type,
      scope: repo ?? "example-org/example-repo",
      tickets: [],
      explicit: null,
      defaultBranch: loaded({ name: "main", sha: "0".repeat(40) }),
      pulls: loaded([]),
      stacks: loaded([]),
      policy,
    };
    const synced = await syncNativeStacks({
      registrar,
      snapshot: emptySnapshot,
    });
    const summary = {
      status: "simulated",
      stackMode: config.stack.mode,
      autoDrain: config.stack.autoDrain,
      stacks: synced,
    };
    writeOutputs(env, { outcome: "simulated", stack_mode: config.stack.mode });
    return { exitCode: 0, stdout: `${JSON.stringify(summary, null, 2)}\n`, stderr: "" };
  }

  const token = (env.GITHUB_PUBLISH_TOKEN ?? env.GITHUB_TOKEN ?? "").trim();
  if (token === "" || repo === undefined) {
    return {
      exitCode: 1,
      stdout: errorCommand("Live stack sync requires GITHUB_PUBLISH_TOKEN (or GITHUB_TOKEN) and repository slug."),
      stderr: "",
    };
  }

  const client = createGitHubHttpClient(token, fetchFn);
  const policy = queuePolicyFromConfig(config);
  // Stacks are planned from pull requests alone, so this job needs no tracker and no tracker credential.
  const evidence = await createGitHubPullEvidenceReader({ repo, get: client.get })(policy);
  const synced = await syncNativeStacks({
    registrar: createGitHubStackRegistrar({ repo, client }),
    snapshot: { scope: repo, policy, ...evidence },
  });
  writeOutputs(env, { outcome: "synced", stack_mode: config.stack.mode });
  return { exitCode: 0, stdout: `${JSON.stringify({ status: "synced", stacks: synced }, null, 2)}\n`, stderr: "" };
};

const readPlan = (path: string): DeliveryPlanRecord => {
  if (!existsSync(path)) throw new Error(`Delivery plan not found at "${path}".`);
  const parsed = parseDeliveryPlan(JSON.parse(readFileSync(path, "utf8")) as unknown);
  if (!parsed.ok) throw new Error(`Invalid delivery plan: ${parsed.reason}`);
  return parsed.plan;
};

type DrainPlan =
  | { readonly ok: true; readonly plan: DeliveryPlanRecord; readonly config: ResolvedRunnerConfig }
  | { readonly ok: false; readonly result: CliResult };

/** Opens Plan & Claim's artifact for a stage that writes on behalf of a stack drain. */
const openDrainPlan = (
  stage: string,
  cwd: string,
  env: HostEnv,
  validateContext: (input: { readonly env: HostEnv; readonly registry: ResolvedRunnerConfig["registry"] }) => string[],
): DrainPlan => {
  const refuse = (reason: string): DrainPlan => ({ ok: false, result: failStage(reason) });
  const artifactDir = actionInput(env, "artifact-dir");
  if (artifactDir === undefined) return refuse(`${stage} needs the artifact-dir that holds Plan & Claim's delivery plan.`);
  const planDir = resolve(cwd, artifactDir);
  const plan = readPlan(join(planDir, "delivery-plan.json"));
  const loadedConfig = loadStageConfig(cwd, undefined, planDir);
  if (!loadedConfig.ok) return loadedConfig;
  const { config } = loadedConfig;
  const problems = validateContext({ env, registry: config.registry });
  if (problems.length > 0) return refuse(problems.join(" "));
  if (!drainsQueue(config, true)) return refuse(`${stage} runs only with stack.mode github-native and stack.autoDrain on.`);
  return { ok: true, plan, config };
};

const writeAccess = (
  stage: string,
  env: HostEnv,
  plan: DeliveryPlanRecord,
  gitRemoteUrl: string | undefined,
): { readonly ok: true; readonly token: string; readonly repo: string; readonly remoteUrl: string } | { readonly ok: false; readonly reason: string } => {
  const token = (env.GITHUB_PUBLISH_TOKEN ?? "").trim();
  const repo = actionInput(env, "repo") ?? env.GITHUB_REPOSITORY;
  if (token === "" || repo === undefined) return { ok: false, reason: `Live ${stage} requires GITHUB_PUBLISH_TOKEN and a repository slug.` };
  if (repo.toLowerCase() !== plan.repositoryId.toLowerCase()) return { ok: false, reason: `The delivery plan is for ${plan.repositoryId}, not ${repo}.` };
  const server = (env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "");
  return { ok: true, token, repo, remoteUrl: gitRemoteUrl ?? `${server}/${repo}.git` };
};

const runRecordDeliveryStage = async ({ cwd, env, gitRemoteUrl }: ActionContext): Promise<CliResult> => {
  const opened = openDrainPlan("Save Fix Budget", cwd, env, validatePublishContext);
  if (!opened.ok) return opened.result;
  const { plan } = opened;
  const parsedJobs = parseSettleJobs(actionInput(env, "job-results") ?? "");
  if (!parsedJobs.ok) return failStage(`${parsedJobs.reason}.`);
  if (parseMode(actionInput(env, "mode")) === "simulated") {
    return { exitCode: 0, stdout: "Simulated: a live run would now save how many fixes this ticket has used.\n", stderr: "" };
  }
  const access = writeAccess("Save Fix Budget", env, plan, gitRemoteUrl);
  if (!access.ok) return failStage(access.reason);
  const delivery = deliveryFrom(parsedJobs.jobs);
  await saveDelivery({ plan, delivery, token: access.token, remoteUrl: access.remoteUrl });
  return { exitCode: 0, stdout: `Saved the fix budget of ticket ${plan.displayId ?? ""} (${delivery.ended}).\n`, stderr: "" };
};

const runDrainStage = async ({ cwd, env, fetchFn, gitRemoteUrl }: ActionContext): Promise<CliResult> => {
  const mode = parseMode(actionInput(env, "mode"));
  const opened = openDrainPlan("Drain", cwd, env, validateDrainContext);
  if (!opened.ok) return opened.result;
  const { plan, config } = opened;
  const drainCount = parseDrainCount(actionInput(env, DRAIN_COUNT_INPUT));
  if (!drainCount.ok) return failStage(drainCount.reason);
  if (!drainsQueue(config, true)) return failStage("Drain runs only with stack.mode github-native and stack.autoDrain on.");

  if (mode === "simulated") {
    writeOutputs(env, { continue: "false", drain_count: "0", outcome: "simulated" });
    return { exitCode: 0, stdout: "Simulated: a live run would now restack, register stacks, and start a run for the next ticket.\n", stderr: "" };
  }

  const access = writeAccess("Drain", env, plan, gitRemoteUrl);
  if (!access.ok) return failStage(access.reason);
  const { token, repo, remoteUrl } = access;
  const policy = deliveryQueuePolicy(config, env);
  const runUrl = actionsRunUrl(env, repo);
  return runDrain({
    env,
    config,
    policy,
    plan,
    policyDigest: computePolicyDigest({
      config,
      checkCommand: config.checks.command ?? "true",
      skillsCommit: loadBundledSkills().commit,
    }),
    token,
    repo: plan.repositoryId,
    remoteUrl,
    tracker: createTrackerFromConfig({
      config,
      cwd,
      env: { ...env, GITHUB_TOKEN: token },
      policy,
      repo,
      defaultBranch: () => Promise.resolve(missing("Drain reads the default branch from GitHub")),
      ...(fetchFn !== undefined ? { fetchFn } : {}),
    }),
    priorCount: drainCount.count,
    explicitTicket: actionInput(env, "ticket") !== undefined,
    delivery: parseDeliveryEnding({
      settleResult: actionInput(env, "settle-result"),
      stage: actionInput(env, "settle-stage"),
      reason: actionInput(env, "settle-reason"),
    }),
    secrets: secretValuesFrom(env),
    ...(runUrl === undefined ? {} : { runUrl }),
    ...(fetchFn !== undefined ? { fetchFn } : {}),
    writeOutputs: (outputs) => {
      writeOutputs(env, outputs);
    },
  });
};

const runContinueDrainStage = async ({ env, fetchFn }: ActionContext): Promise<CliResult> => {
  if (parseMode(actionInput(env, "mode")) !== "live") return failStage("Continue Drain only runs in live mode.");
  const problems = validateContinueDrainContext({ env });
  if (problems.length > 0) return failStage(problems.join(" "));
  const drainCount = parseDrainCount(actionInput(env, DRAIN_COUNT_INPUT));
  if (!drainCount.ok || drainCount.count === null) return failStage("Continue Drain needs the number of tickets the drain has run.");
  const repo = parseRepositorySlug(env.GITHUB_REPOSITORY);
  return continueDrain({
    token: (env.GITHUB_DISPATCH_TOKEN ?? "").trim(),
    repo,
    defaultBranch: actionInput(env, "default-branch") ?? "main",
    workflowRef: env.GITHUB_WORKFLOW_REF,
    count: drainCount.count,
    originalInputs: JSON.parse(actionInput(env, "event-inputs") ?? "null"),
    ...(fetchFn !== undefined ? { fetchFn } : {}),
  });
};

type StageHandler = (context: ActionContext) => Promise<CliResult>;

const STAGES: Readonly<Record<string, StageHandler>> = {
  "plan-claim": runPlanClaimStage,
  engineer: runEngineerStage,
  publish: runPublishStage,
  report: runReportStage,
  settle: runSettleStage,
  preflight: runPreflightStage,
  simulate: runSimulateStage,
  stack: runStackStage,
  "record-delivery": runRecordDeliveryStage,
  drain: runDrainStage,
  "continue-drain": runContinueDrainStage,
};

export const runActionStage = async (context: ActionContext): Promise<CliResult> => {
  // Capture secret values BEFORE any stage runs (some stages strip provider credentials from process.env).
  const secrets = secretValuesFrom(context.env);
  const name = actionInput(context.env, "stage") ?? "";
  const stage = Object.hasOwn(STAGES, name) ? STAGES[name] : undefined;
  const failed = (message: string): CliResult => ({
    exitCode: 1,
    stdout: errorCommand(sanitise(message, secrets, 1_000)),
    stderr: "",
  });
  if (stage === undefined) {
    return failed(`Unknown stage "${name}". Use one of: ${ACTION_STAGES.join(", ")}.`);
  }
  try {
    // Stages return text built from tool output and config; redact it on the way out, as for thrown errors.
    const result = await stage(context);
    return { ...result, stdout: redactSecrets(result.stdout, secrets), stderr: redactSecrets(result.stderr, secrets) };
  } catch (error) {
    return failed(errorMessage(error));
  }
};
