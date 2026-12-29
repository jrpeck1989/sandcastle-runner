/**
 * Pure scaffolding generator for `sandcastle-runner init`.
 *
 * Produces a minimal, schema-valid `sandcastle-runner.config.json` (kept
 * outside `.factory/`), an optional commit-SHA-pinned GitHub Actions caller
 * workflow tailored to the chosen tracker and harnesses, an optional workflow
 * that starts a stack drain when a runner pull request merges, and an optional
 * language-agnostic project Dockerfile snippet copying pinned CLIs from the
 * `harness-binaries` image.
 */
import {
  CONFIG_SCHEMA_VERSION,
  CONTAINER_RUNTIMES,
  parseRunnerConfig,
  TRACKER_TYPES,
  validateConfigPath,
  type ContainerRuntime,
  type TrackerType,
} from "./config-schema.ts";
import { collectDisableAutoUpdateEnv, getHarnessBinariesManifest } from "./harness-binaries.ts";
import {
  CREDENTIAL_MODES,
  getDefaultRegistry,
  HARNESS_IDS,
  isCredentialMode,
  isHarnessId,
  sameUnderlyingModel,
  type CredentialMode,
  type HarnessId,
  type HarnessRegistry,
  type ModelPreset,
  type Role,
} from "./harness-registry.ts";
import { DEFAULT_BRANCH_PREFIX } from "./pull-evidence.ts";
import { trackerSupportsCiDrain } from "./stack-drain.ts";

export const DEFAULT_CONFIG_PATH = "sandcastle-runner.config.json";
export const DEFAULT_WORKFLOW_PATH = ".github/workflows/sandcastle-delivery.yml";
export const DRAIN_TRIGGER_PATH = ".github/workflows/drain-after-merge.yml";
export const DEFAULT_DOCKERFILE_PATH = ".sandcastle/Dockerfile";
export const DEFAULT_RUNNER_REPO = "jrpeck1989/sandcastle-runner";
export const DEFAULT_BASE_IMAGE = "debian:bookworm-slim";
export const PLACEHOLDER_RELEASE_SHA = "0000000000000000000000000000000000000000";
export const PLACEHOLDER_HARNESS_IMAGE =
  "ghcr.io/jrpeck1989/sandcastle-runner-harness-binaries@sha256:0000000000000000000000000000000000000000000000000000000000000000";

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const APP_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
/** GitHub runs workflows only from this directory, and the drain trigger names the file in a script variable. */
const WORKFLOW_FILE_PATTERN = /^\.github\/workflows\/([A-Za-z0-9_][A-Za-z0-9_.-]*\.ya?ml)$/;

export interface InitScaffoldOptions {
  readonly configPath?: string;
  readonly tracker?: TrackerType;
  readonly teamKey?: string;
  readonly ticketsDir?: string;
  readonly implementHarness?: HarnessId;
  readonly reviewHarness?: HarnessId;
  /** Billing mode for every role. Each chosen harness must support it. Defaults to each harness's own default. */
  readonly credentialMode?: CredentialMode;
  readonly checkCommand?: string;
  readonly runtime?: ContainerRuntime;
  readonly image?: string;
  readonly includeWorkflow?: boolean;
  readonly workflowPath?: string;
  readonly runnerRepo?: string;
  readonly runnerRef?: string;
  readonly reviewApp?: string;
  /** Turns stack draining on, and adds a workflow that starts a drain when a runner pull request merges. */
  readonly drainAfterMerge?: boolean;
  readonly includeDockerfile?: boolean;
  readonly dockerfilePath?: string;
  readonly baseImage?: string;
  readonly registry?: HarnessRegistry;
}

export type ScaffoldFileKind = "config" | "workflow" | "dockerfile";

export interface ScaffoldFile {
  readonly path: string;
  readonly kind: ScaffoldFileKind;
  readonly content: string;
}

export type InitScaffoldResult =
  | {
      readonly ok: true;
      readonly files: readonly ScaffoldFile[];
      readonly notes: readonly string[];
    }
  | {
      readonly ok: false;
      readonly errors: readonly string[];
    };

export interface WrittenScaffoldFile {
  readonly path: string;
  readonly kind: ScaffoldFileKind;
  readonly action: "created" | "overwritten";
}

const isSafeRelativePath = (value: string): boolean => {
  const normalized = value.replace(/\\/g, "/").trim();
  if (normalized === "" || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) return false;
  const segments = normalized.split("/");
  return !segments.includes("..") && !segments.includes(".") && segments.every((segment) => segment.length > 0);
};

const normalizeRelativePath = (value: string): string => value.replace(/\\/g, "/").trim();

const presetsForHarness = (registry: HarnessRegistry, harness: HarnessId, role: Role): ModelPreset[] =>
  Object.values(registry.models).filter((preset) => preset.harness === harness && preset.allowedRoles.includes(role));

const pickImplementPreset = (registry: HarnessRegistry, harness: HarnessId): ModelPreset | undefined => {
  const defaultKey = registry.defaultRolePresets.implement;
  const defaultPreset = registry.models[defaultKey];
  if (defaultPreset !== undefined && defaultPreset.harness === harness && defaultPreset.allowedRoles.includes("implement")) {
    return defaultPreset;
  }
  return presetsForHarness(registry, harness, "implement")[0];
};

const pickReviewPreset = (
  registry: HarnessRegistry,
  reviewHarness: HarnessId | undefined,
  implementPreset: ModelPreset,
): ModelPreset | undefined => {
  const isDistinct = (candidate: ModelPreset): boolean =>
    !sameUnderlyingModel(candidate.underlyingModel ?? candidate.modelId, implementPreset.underlyingModel ?? implementPreset.modelId);

  if (reviewHarness !== undefined) {
    const defaultKey = registry.defaultRolePresets.review;
    const defaultPreset = registry.models[defaultKey];
    if (
      defaultPreset !== undefined &&
      defaultPreset.harness === reviewHarness &&
      defaultPreset.allowedRoles.includes("review") &&
      isDistinct(defaultPreset)
    ) {
      return defaultPreset;
    }
    return presetsForHarness(registry, reviewHarness, "review").find(isDistinct);
  }

  // Prefer a distinct preset on the same harness if available; otherwise fall back to the registry default reviewer.
  const sameHarnessDistinct = presetsForHarness(registry, implementPreset.harness, "review").find(isDistinct);
  if (sameHarnessDistinct !== undefined) return sameHarnessDistinct;

  const defaultReview = registry.models[registry.defaultRolePresets.review];
  if (defaultReview !== undefined && defaultReview.allowedRoles.includes("review") && isDistinct(defaultReview)) {
    return defaultReview;
  }

  return Object.values(registry.models).find((preset) => preset.allowedRoles.includes("review") && isDistinct(preset));
};

/** Why a harness cannot use a credential mode, or null. */
const credentialModeProblem = (
  registry: HarnessRegistry,
  harness: HarnessId,
  credentialMode: CredentialMode,
): string | null => {
  const supported = registry.harnesses[harness].supportedCredentialModes;
  return supported.includes(credentialMode)
    ? null
    : `Harness "${harness}" does not support credential mode "${credentialMode}". Supported: ${supported.join(", ")}.`;
};

const buildCallerWorkflow = (params: {
  readonly configPath: string;
  readonly tracker: TrackerType;
  readonly harnesses: readonly HarnessId[];
  readonly credentialMode?: CredentialMode;
  readonly runnerRepo: string;
  readonly runnerRef: string;
  readonly reviewApp?: string;
  readonly stackDrain: boolean;
  readonly registry: HarnessRegistry;
}): string => {
  const isPlaceholder = params.runnerRef === PLACEHOLDER_RELEASE_SHA;
  const usesLine = isPlaceholder
    ? `${params.runnerRepo}/.github/workflows/delivery.yml@${params.runnerRef} # REPLACE WITH RELEASE COMMIT SHA`
    : `${params.runnerRepo}/.github/workflows/delivery.yml@${params.runnerRef}`;
  const reviewAppLine =
    params.reviewApp !== undefined
      ? `      review-app: ${params.reviewApp}`
      : '      review-app: "" # Review GitHub App slug (from github.com/apps/<slug>); set to build on open pull requests';

  const secretEntries: { readonly name: string; readonly comment?: string }[] = [
    { name: "SANDCASTLE_APP_CLIENT_ID", comment: "GitHub App client ID (publish/claim)" },
    { name: "SANDCASTLE_APP_PRIVATE_KEY", comment: "GitHub App private key" },
    { name: "SANDCASTLE_REVIEW_APP_CLIENT_ID", comment: "Checks-only GitHub App client ID (independent review report)" },
    { name: "SANDCASTLE_REVIEW_APP_PRIVATE_KEY", comment: "Checks-only GitHub App private key" },
  ];

  if (params.tracker === "linear") {
    secretEntries.push({ name: "LINEAR_API_KEY", comment: "Linear API key for tracker queries and stage updates" });
  }

  const seenSecrets = new Set<string>(secretEntries.map((entry) => entry.name));
  for (const harnessId of params.harnesses) {
    const def = params.registry.harnesses[harnessId];
    const credentialMode = params.credentialMode ?? def.defaultCredentialMode;
    const slot = def.credentials[credentialMode];
    if (slot !== undefined && !seenSecrets.has(slot.hostEnvVar)) {
      seenSecrets.add(slot.hostEnvVar);
      secretEntries.push({
        name: slot.hostEnvVar,
        comment: `${def.label} (${credentialMode}) credential — keep exclusively one mode set`,
      });
    }
  }

  const secretLines = secretEntries.map(
    (entry) => `      ${entry.name}: \${{ secrets.${entry.name} }}${entry.comment !== undefined ? ` # ${entry.comment}` : ""}`,
  );

  return [
    "name: Sandcastle Delivery",
    "",
    "# Caller workflow for sandcastle-runner.",
    "# Triggered manually via workflow_dispatch (never on unreviewed branch pushes or pull_request_target).",
    "# Pin the reusable workflow below to a verified 40-hex release commit SHA.",
    "on:",
    "  workflow_dispatch:",
    "    inputs:",
    "      issue:",
    "        description: Optional ticket ID to run (disables autoDrain; leave blank to pick the next eligible ticket or drain the queue)",
    "        type: string",
    "        required: false",
    '        default: ""',
    "      mode:",
    "        description: Execution mode (use simulated before enabling live writes)",
    "        type: choice",
    "        required: true",
    "        default: simulated",
    "        options:",
    "          - simulated",
    "          - live",
    "      drain-count:",
    "        description: Leave blank. The runner sets it when it drains a stack queue (stack.autoDrain)",
    "        type: string",
    "        required: false",
    '        default: ""',
    "",
    "# Deny all default workflow permissions; grant only minimum required scopes explicitly.",
    "permissions: {}",
    "",
    ...(params.stackDrain
      ? [
          "# One delivery at a time, so a drain's follow-up run waits for the run that started it.",
          "concurrency:",
          "  group: sandcastle-delivery",
          "  cancel-in-progress: false",
          "",
        ]
      : []),
    "jobs:",
    "  deliver:",
    `    uses: ${usesLine}`,
    "    permissions:",
    "      contents: read",
    "    with:",
    `      config-path: ${params.configPath}`,
    "      issue: ${{ inputs.issue }}",
    "      mode: ${{ inputs.mode }}",
    ...(params.stackDrain ? ["      stack-drain: true"] : []),
    reviewAppLine,
    "    secrets:",
    ...secretLines,
    "",
  ].join("\n");
};

const buildDrainTrigger = (deliveryWorkflow: string): string => {
  const conditions = [
    "github.event.pull_request.merged",
    `startsWith(github.head_ref, '${DEFAULT_BRANCH_PREFIX}')`,
    "github.event.pull_request.base.ref == github.event.repository.default_branch",
    "github.event.pull_request.head.repo.full_name == github.repository",
  ];
  return [
    "name: Drain After Merge",
    "",
    "# Starts a stack drain when a runner pull request merges into the default branch, so the pull",
    "# requests above it move on by themselves. GitHub does not always rebase them.",
    "# Every merge can use your model providers. To stop that, disable this workflow on the Actions page.",
    "on:",
    "  pull_request:",
    "    types: [closed]",
    "",
    "permissions: {}",
    "",
    "# Several pull requests of a stack can merge at once, and only the last one has to start a drain.",
    "# Any other pull request gets a group of its own, so closing it never cancels a waiting drain.",
    "concurrency:",
    "  group: >-",
    "    drain-after-merge-${{",
    ...conditions.map((condition) => `    ${condition} &&`),
    "    'stack' || github.run_id }}",
    "  cancel-in-progress: true",
    "",
    "jobs:",
    "  start:",
    "    name: Start a drain",
    "    if: >-",
    ...conditions.map((condition, index) => `      ${condition}${index === conditions.length - 1 ? "" : " &&"}`),
    "    runs-on: ubuntu-24.04",
    "    timeout-minutes: 5",
    "    permissions:",
    "      actions: write # Start the delivery workflow. This job has no other access and checks out no code.",
    "    steps:",
    "      - name: Give GitHub time to finish its own rebase",
    "        run: sleep 60",
    "      - name: Start the delivery workflow",
    "        env:",
    "          GH_TOKEN: ${{ github.token }}",
    "          GH_REPO: ${{ github.repository }}",
    `          DELIVERY_WORKFLOW: ${deliveryWorkflow}`,
    "          DEFAULT_BRANCH: ${{ github.event.repository.default_branch }}",
    '        run: gh workflow run "$DELIVERY_WORKFLOW" --ref "$DEFAULT_BRANCH" -f mode=live',
    "",
  ].join("\n");
};

const buildProjectDockerfile = (baseImage: string): string => {
  const manifest = getHarnessBinariesManifest();
  const disableEnv = collectDisableAutoUpdateEnv(manifest);
  const envEntries = [
    "HOME=/home/agent",
    ...Object.entries(disableEnv)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${key}=${value}`),
  ];

  const envBlock = envEntries
    .map((entry, index) => {
      const prefix = index === 0 ? "ENV " : "    ";
      const suffix = index === envEntries.length - 1 ? "" : " \\";
      return `${prefix}${entry}${suffix}`;
    })
    .join("\n");

  return [
    "# syntax=docker/dockerfile:1",
    "",
    "# Project sandbox Dockerfile for sandcastle-runner.",
    "# Copies checksum-verified pinned harness CLIs from the harness-binaries image",
    "# into your own language/polyglot base image with zero base-image lock-in.",
    "# Replace HARNESS_BINARIES_IMAGE with a published immutable @sha256 digest.",
    `ARG HARNESS_BINARIES_IMAGE=${PLACEHOLDER_HARNESS_IMAGE}`,
    "FROM ${HARNESS_BINARIES_IMAGE} AS harness-binaries",
    "",
    "# Customize BASE_IMAGE for your stack (Node, Python, Go, Terraform, or polyglot).",
    `FROM ${baseImage}`,
    "",
    "# Copy all pinned harness binaries and the version manifest in one line.",
    "COPY --from=harness-binaries /usr/local/ /usr/local/",
    "",
    "# Keep pinned harness CLIs deterministic in unattended sandboxes.",
    envBlock,
    "",
    "# Run as a non-root user aligned with host/runner UID and GID.",
    "ARG AGENT_UID=1000",
    "ARG AGENT_GID=1000",
    "RUN set -eu; \\",
    '  groupadd -o -g "${AGENT_GID}" agent 2>/dev/null || true; \\',
    '  useradd -o -u "${AGENT_UID}" -g "${AGENT_GID}" -m -d /home/agent agent 2>/dev/null || true; \\',
    "  mkdir -p /home/agent/workspace; \\",
    '  chown -R "${AGENT_UID}:${AGENT_GID}" /home/agent; \\',
    "  chmod -R a+rwX /home/agent",
    "",
    "USER ${AGENT_UID}:${AGENT_GID}",
    "WORKDIR /home/agent",
    "",
    'ENTRYPOINT ["sleep", "infinity"]',
    "",
  ].join("\n");
};

/**
 * Generates deterministic scaffolding files (`sandcastle-runner.config.json`,
 * optional pinned caller workflow, optional project Dockerfile) and validates
 * the generated config against the runner schema before returning.
 */
export const buildInitScaffold = (options: InitScaffoldOptions = {}): InitScaffoldResult => {
  const registry = options.registry ?? getDefaultRegistry();
  const errors: string[] = [];
  const notes: string[] = [];

  const configPath = normalizeRelativePath(options.configPath ?? DEFAULT_CONFIG_PATH);
  if (!isSafeRelativePath(configPath)) {
    errors.push(`Config path "${configPath}" must be a clean relative path without ".." segments.`);
  } else {
    const pathValidation = validateConfigPath(configPath);
    if (!pathValidation.ok) {
      errors.push(pathValidation.issue.message);
    }
  }

  const tracker: TrackerType = options.tracker ?? "github-issues";
  if (!(TRACKER_TYPES as readonly string[]).includes(tracker)) {
    errors.push(`Unsupported tracker "${tracker}". Supported: ${TRACKER_TYPES.join(", ")}.`);
  }

  const runtime: ContainerRuntime = options.runtime ?? "docker";
  if (!(CONTAINER_RUNTIMES as readonly string[]).includes(runtime)) {
    errors.push(`Unsupported container runtime "${runtime}". Supported: ${CONTAINER_RUNTIMES.join(", ")}.`);
  }

  const implementHarness: HarnessId = options.implementHarness ?? "claude-code";
  if (!isHarnessId(implementHarness)) {
    errors.push(`Unsupported implement harness "${String(implementHarness)}". Supported: ${HARNESS_IDS.join(", ")}.`);
  }

  const reviewHarness = options.reviewHarness;
  if (reviewHarness !== undefined && !isHarnessId(reviewHarness)) {
    errors.push(`Unsupported review harness "${String(reviewHarness)}". Supported: ${HARNESS_IDS.join(", ")}.`);
  }

  const credentialMode = options.credentialMode;
  if (credentialMode !== undefined) {
    if (!isCredentialMode(credentialMode)) {
      errors.push(`Unsupported credential mode "${String(credentialMode)}". Supported: ${CREDENTIAL_MODES.join(", ")}.`);
    } else {
      for (const harness of new Set([implementHarness, reviewHarness])) {
        if (!isHarnessId(harness)) continue;
        const problem = credentialModeProblem(registry, harness, credentialMode);
        if (problem !== null) errors.push(problem);
      }
    }
  }

  const includeWorkflow = options.includeWorkflow ?? tracker !== "local-markdown";
  const workflowPath = normalizeRelativePath(options.workflowPath ?? DEFAULT_WORKFLOW_PATH);
  if (includeWorkflow && !isSafeRelativePath(workflowPath)) {
    errors.push(`Workflow path "${workflowPath}" must be a clean relative path without ".." segments.`);
  }

  const runnerRepo = (options.runnerRepo ?? DEFAULT_RUNNER_REPO).trim();
  if (includeWorkflow && !REPO_SLUG_PATTERN.test(runnerRepo)) {
    errors.push(`Runner repository "${runnerRepo}" must be an "owner/repo" slug.`);
  }

  const runnerRef = (options.runnerRef ?? PLACEHOLDER_RELEASE_SHA).trim();
  if (includeWorkflow && !COMMIT_SHA_PATTERN.test(runnerRef)) {
    errors.push(
      `Runner ref "${runnerRef}" must be a full 40-character lowercase hex commit SHA (not a floating tag or branch).`,
    );
  }

  const rawReviewApp = options.reviewApp?.trim();
  const reviewApp = rawReviewApp === undefined || rawReviewApp === "" ? undefined : rawReviewApp;
  if (reviewApp !== undefined && !APP_SLUG_PATTERN.test(reviewApp)) {
    errors.push(
      `Review App slug "${reviewApp}" must be a lowercase slug containing only letters, digits, and hyphens (from github.com/apps/<slug>).`,
    );
  }

  const drainAfterMerge = options.drainAfterMerge === true;
  const deliveryWorkflow = WORKFLOW_FILE_PATTERN.exec(workflowPath)?.[1];
  if (drainAfterMerge) {
    if (!trackerSupportsCiDrain(tracker)) {
      errors.push(`Draining after a merge works only with the github-issues or linear tracker, not "${tracker}".`);
    }
    if (!includeWorkflow) errors.push("Draining after a merge needs the delivery workflow, so it cannot be combined with --no-workflow.");
    else if (deliveryWorkflow === undefined) {
      errors.push(`To drain after a merge, the delivery workflow must be a .yml or .yaml file directly in .github/workflows, not "${workflowPath}".`);
    } else if (workflowPath === DRAIN_TRIGGER_PATH) {
      errors.push(`The delivery workflow needs a different file name: ${DRAIN_TRIGGER_PATH} is the workflow that starts it after a merge.`);
    }
  }

  const includeDockerfile = options.includeDockerfile === true;
  const dockerfilePath = normalizeRelativePath(options.dockerfilePath ?? DEFAULT_DOCKERFILE_PATH);
  if (includeDockerfile && !isSafeRelativePath(dockerfilePath)) {
    errors.push(`Dockerfile path "${dockerfilePath}" must be a clean relative path without ".." segments.`);
  }

  const baseImage = (options.baseImage ?? DEFAULT_BASE_IMAGE).trim();
  if (includeDockerfile && (baseImage === "" || /\s/.test(baseImage))) {
    errors.push(`Base image "${baseImage}" must be a non-empty Docker image reference without whitespace.`);
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const implementPreset = pickImplementPreset(registry, implementHarness);
  if (implementPreset === undefined) {
    return {
      ok: false,
      errors: [`No default implement model preset is defined for harness "${implementHarness}".`],
    };
  }

  const reviewPreset = pickReviewPreset(registry, reviewHarness, implementPreset);
  if (reviewPreset === undefined) {
    return {
      ok: false,
      errors: [
        `Cannot select a distinct reviewer preset for harness "${reviewHarness ?? implementHarness}" alongside "${implementPreset.key}". Choose a different --review-harness so the independent reviewer uses a distinct underlying model.`,
      ],
    };
  }

  // Without --review-harness the reviewer is picked above, so its harness is only known now.
  const reviewerProblem =
    credentialMode === undefined ? null : credentialModeProblem(registry, reviewPreset.harness, credentialMode);
  if (reviewerProblem !== null) {
    return {
      ok: false,
      errors: [`${reviewerProblem} It was selected as the default reviewer; choose a different --review-harness.`],
    };
  }

  // The same order in which the config resolver picks a PR writer that the config leaves out.
  const prWriterPresetKey =
    registry.defaultPrWriterPresets?.[implementPreset.harness] ??
    presetsForHarness(registry, implementPreset.harness, "pr-writer")[0]?.key ??
    registry.defaultRolePresets["pr-writer"];
  const prWriterPreset = registry.models[prWriterPresetKey];
  // The PR writer inherits the implementer's credential only on the same harness; a custom registry can map it elsewhere.
  const separatePrWriter =
    prWriterPreset !== undefined && prWriterPreset.harness !== implementPreset.harness ? prWriterPreset : undefined;
  const prWriterProblem =
    credentialMode === undefined || separatePrWriter === undefined
      ? null
      : credentialModeProblem(registry, separatePrWriter.harness, credentialMode);
  if (prWriterProblem !== null) {
    return { ok: false, errors: [`${prWriterProblem} The registry assigns it to the pr-writer role.`] };
  }

  const usesUnverifiedModel =
    !implementPreset.verified || !reviewPreset.verified || (prWriterPreset !== undefined && !prWriterPreset.verified);

  const trackerConfig: Record<string, unknown> = {
    type: tracker,
    ticketFilter: "leaf",
    ...(tracker === "linear" ? { teamKey: (options.teamKey ?? "ENG").trim() } : {}),
    ...(tracker === "local-markdown" ? { directory: (options.ticketsDir ?? "tickets").trim() } : {}),
  };

  const containerConfig: Record<string, unknown> = {
    runtime,
    ...(options.image !== undefined && options.image.trim() !== "" ? { image: options.image.trim() } : {}),
  };

  const checksConfig: Record<string, unknown> | undefined =
    options.checkCommand !== undefined && options.checkCommand.trim() !== ""
      ? { command: options.checkCommand.trim() }
      : undefined;

  const usesDefaultRoleAssignments =
    implementPreset.key === registry.defaultRolePresets.implement &&
    reviewPreset.key === registry.defaultRolePresets.review;

  const roleConfig = (preset: ModelPreset): Record<string, unknown> => ({
    preset: preset.key,
    ...(credentialMode !== undefined ? { credentialMode } : {}),
  });

  const rawConfig: Record<string, unknown> = {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    requireDistinctReviewer: true,
    prCopyMode: "llm",
    tracker: trackerConfig,
    ...(checksConfig !== undefined ? { checks: checksConfig } : {}),
    ...(!usesDefaultRoleAssignments || credentialMode !== undefined
      ? {
          roles: {
            implement: roleConfig(implementPreset),
            fix: roleConfig(implementPreset),
            review: roleConfig(reviewPreset),
            ...(credentialMode !== undefined && separatePrWriter !== undefined
              ? { "pr-writer": roleConfig(separatePrWriter) }
              : {}),
          },
        }
      : {}),
    ...(usesUnverifiedModel
      ? {
          verifiedCapabilities: {
            requireVerifiedModels: false,
          },
        }
      : {}),
    container: containerConfig,
    ...(drainAfterMerge ? { stack: { mode: "github-native", autoDrain: true } } : {}),
  };

  const validation = parseRunnerConfig(rawConfig, registry);
  if (!validation.ok) {
    return {
      ok: false,
      errors: validation.issues.map((issue) => `[${issue.code}] ${issue.path || "<root>"}: ${issue.message}`),
    };
  }

  const files: ScaffoldFile[] = [
    {
      path: configPath,
      kind: "config",
      content: `${JSON.stringify(rawConfig, null, 2)}\n`,
    },
  ];

  if (includeWorkflow) {
    const activeHarnesses = [
      ...new Set<HarnessId>([
        implementPreset.harness,
        reviewPreset.harness,
        ...(separatePrWriter !== undefined ? [separatePrWriter.harness] : []),
      ]),
    ];
    files.push({
      path: workflowPath,
      kind: "workflow",
      content: buildCallerWorkflow({
        configPath,
        tracker,
        harnesses: activeHarnesses,
        ...(credentialMode !== undefined ? { credentialMode } : {}),
        runnerRepo,
        runnerRef,
        ...(reviewApp !== undefined ? { reviewApp } : {}),
        stackDrain: drainAfterMerge,
        registry,
      }),
    });
    if (drainAfterMerge && deliveryWorkflow !== undefined) {
      files.push({ path: DRAIN_TRIGGER_PATH, kind: "workflow", content: buildDrainTrigger(deliveryWorkflow) });
      notes.push(
        "Give the delivery GitHub App the repository permission Actions: Read and write, and accept the change on its installation. Without it, a drain stops after one ticket.",
        `Merging a runner pull request now starts a live drain, which uses your model providers. To switch that off, delete ${DRAIN_TRIGGER_PATH} or disable it on the Actions page.`,
      );
    }
    if (runnerRef === PLACEHOLDER_RELEASE_SHA) {
      notes.push(
        `Replace the placeholder commit SHA (${PLACEHOLDER_RELEASE_SHA}) in ${workflowPath} with a verified release commit SHA before running in CI.`,
      );
    }
    if (reviewApp === undefined) {
      notes.push(
        `Set review-app in ${workflowPath} to your review GitHub App's slug (from github.com/apps/<slug>) if you want dependent tickets to build on open pull requests.`,
      );
    }
  }

  if (includeDockerfile) {
    files.push({
      path: dockerfilePath,
      kind: "dockerfile",
      content: buildProjectDockerfile(baseImage),
    });
    notes.push(`Replace HARNESS_BINARIES_IMAGE digest in ${dockerfilePath} with a published immutable digest.`);
  }

  if (checksConfig === undefined) {
    notes.push(`Set checks.command in ${configPath} before running live delivery (e.g. "npm run check", "pytest", or "go test ./...").`);
  }

  if (usesUnverifiedModel) {
    const unverifiedKeys = [
      ...new Set(
        [implementPreset, reviewPreset, ...(prWriterPreset === undefined ? [] : [prWriterPreset])]
          .filter((preset) => !preset.verified)
          .map((preset) => preset.key),
      ),
    ];
    notes.push(
      `One or more selected presets (${unverifiedKeys.join(", ")}) are not yet marked verified in the default registry. Run live preflight and verify them before enabling live automated writes.`,
    );
  }

  return { ok: true, files, notes };
};

/** Renders a concise human-readable summary of scaffolded files and next steps. */
export const renderInitSummary = (
  written: readonly WrittenScaffoldFile[],
  notes: readonly string[],
): string => {
  const lines = ["Initialized sandcastle-runner:", ""];
  for (const file of written) {
    lines.push(`  [${file.action}] ${file.path} (${file.kind})`);
  }
  if (notes.length > 0) {
    lines.push("", "Next steps:");
    for (const note of notes) {
      lines.push(`  - ${note}`);
    }
  }
  lines.push("", "Run `sandcastle-runner doctor` to audit your repository before enabling live writes.");
  return `${lines.join("\n")}\n`;
};
