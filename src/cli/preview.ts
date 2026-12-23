/**
 * Read-only `preview` CLI subcommand.
 *
 * Inspects the configured `IssueTracker` without mutating remote state and
 * without calling any model, displaying which ticket would run next, its
 * resolved base branch, and the exact skip reason for every other ticket.
 */
import { appendFileSync } from "node:fs";
import { loadRunnerConfig } from "../adapters/config-loader.ts";
import { gitTry } from "../adapters/git.ts";
import { createReadOnlyTrackerFromConfig } from "../adapters/tracker-factory.ts";
import {
  STACK_MODES,
  TICKET_FILTERS,
  TRACKER_TYPES,
  type StackMode,
  type TicketFilter,
  type TrackerType,
} from "../core/config-schema.ts";
import {
  DEFAULT_APPROVAL_CHECK_NAME,
  queuePolicyFromConfig,
  type QueuePolicyOverrides,
  type ReadOnlyIssueTracker,
} from "../core/issue-tracker.ts";
import { gitHubSlugFromRemoteUrl } from "../core/local-profile.ts";
import {
  formatQueuePreviewJson,
  parseTicketIdInput,
  previewQueue,
  renderQueuePreviewMarkdown,
} from "../core/queue-preview.ts";
import type { CliResult } from "./index.ts";

export interface PreviewCliOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly tracker?: ReadOnlyIssueTracker;
  readonly fetchFn?: typeof fetch;
  readonly writeStepSummary?: (markdown: string) => void;
}

interface ParsedPreviewArgs {
  readonly configPath?: string;
  readonly trackerType?: TrackerType;
  readonly repo?: string;
  readonly teamKey?: string;
  readonly directory?: string;
  readonly defaultBranch?: string;
  readonly issue?: string;
  readonly targetTickets: readonly string[];
  readonly lightweightStack?: boolean;
  readonly json: boolean;
  readonly ticketFilter?: TicketFilter;
  readonly stackMode?: StackMode;
  readonly maxStacks?: number;
  readonly maxPullsPerStack?: number;
  readonly reviewApp?: string;
  readonly reviewCheck?: string;
}

const takeFlagValue = (args: readonly string[], index: number, flag: string): string => {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Flag ${flag} requires a value.`);
  }
  return value;
};

const parsePositiveFlag = (name: string, raw: string): number => {
  if (!/^[1-9]\d{0,2}$/.test(raw.trim())) {
    throw new Error(`${name} must be a whole number from 1 to 999, got "${raw}".`);
  }
  return Number(raw.trim());
};

const parsePreviewArgs = (args: readonly string[]): ParsedPreviewArgs => {
  let configPath: string | undefined;
  let trackerType: TrackerType | undefined;
  let repo: string | undefined;
  let teamKey: string | undefined;
  let directory: string | undefined;
  let defaultBranch: string | undefined;
  let issue: string | undefined;
  const targetTickets: string[] = [];
  let lightweightStack: boolean | undefined;
  let json = false;
  let ticketFilter: TicketFilter | undefined;
  let stackMode: StackMode | undefined;
  let maxStacks: number | undefined;
  let maxPullsPerStack: number | undefined;
  let reviewApp: string | undefined;
  let reviewCheck: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--lightweight-stack") {
      lightweightStack = true;
    } else if (arg === "--config") {
      configPath = takeFlagValue(args, i, "--config");
      i += 1;
    } else if (arg === "--tracker") {
      const value = takeFlagValue(args, i, "--tracker");
      if (!(TRACKER_TYPES as readonly string[]).includes(value)) {
        throw new Error(`--tracker must be one of: ${TRACKER_TYPES.join(", ")}.`);
      }
      trackerType = value as TrackerType;
      i += 1;
    } else if (arg === "--repo") {
      repo = takeFlagValue(args, i, "--repo");
      i += 1;
    } else if (arg === "--team") {
      teamKey = takeFlagValue(args, i, "--team");
      i += 1;
    } else if (arg === "--dir" || arg === "--directory") {
      directory = takeFlagValue(args, i, arg);
      i += 1;
    } else if (arg === "--default-branch") {
      defaultBranch = takeFlagValue(args, i, "--default-branch");
      i += 1;
    } else if (arg === "--issue" || arg === "--ticket") {
      issue = takeFlagValue(args, i, arg);
      i += 1;
    } else if (arg === "--tickets") {
      const rawList = takeFlagValue(args, i, "--tickets");
      for (const item of rawList.split(",")) {
        const parsedId = parseTicketIdInput(item);
        if (parsedId !== null) targetTickets.push(parsedId);
      }
      i += 1;
    } else if (arg === "--target") {
      const parsedId = parseTicketIdInput(takeFlagValue(args, i, "--target"));
      if (parsedId !== null) targetTickets.push(parsedId);
      i += 1;
    } else if (arg === "--ticket-filter") {
      const value = takeFlagValue(args, i, "--ticket-filter");
      if (!(TICKET_FILTERS as readonly string[]).includes(value)) {
        throw new Error(`--ticket-filter must be one of: ${TICKET_FILTERS.join(", ")}.`);
      }
      ticketFilter = value as TicketFilter;
      i += 1;
    } else if (arg === "--stack-mode") {
      const value = takeFlagValue(args, i, "--stack-mode");
      if (!(STACK_MODES as readonly string[]).includes(value)) {
        throw new Error(`--stack-mode must be one of: ${STACK_MODES.join(", ")}.`);
      }
      stackMode = value as StackMode;
      i += 1;
    } else if (arg === "--max-stacks") {
      maxStacks = parsePositiveFlag("--max-stacks", takeFlagValue(args, i, "--max-stacks"));
      i += 1;
    } else if (arg === "--max-pulls-per-stack") {
      maxPullsPerStack = parsePositiveFlag("--max-pulls-per-stack", takeFlagValue(args, i, "--max-pulls-per-stack"));
      i += 1;
    } else if (arg === "--review-app") {
      reviewApp = takeFlagValue(args, i, "--review-app");
      i += 1;
    } else if (arg === "--review-check") {
      reviewCheck = takeFlagValue(args, i, "--review-check");
      i += 1;
    } else {
      throw new Error(`Unknown preview option "${arg}".`);
    }
  }

  return {
    ...(configPath !== undefined ? { configPath } : {}),
    ...(trackerType !== undefined ? { trackerType } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(teamKey !== undefined ? { teamKey } : {}),
    ...(directory !== undefined ? { directory } : {}),
    ...(defaultBranch !== undefined ? { defaultBranch } : {}),
    ...(issue !== undefined ? { issue } : {}),
    targetTickets,
    ...(lightweightStack !== undefined ? { lightweightStack } : {}),
    json,
    ...(ticketFilter !== undefined ? { ticketFilter } : {}),
    ...(stackMode !== undefined ? { stackMode } : {}),
    ...(maxStacks !== undefined ? { maxStacks } : {}),
    ...(maxPullsPerStack !== undefined ? { maxPullsPerStack } : {}),
    ...(reviewApp !== undefined ? { reviewApp } : {}),
    ...(reviewCheck !== undefined ? { reviewCheck } : {}),
  };
};

const redactSecrets = (text: string, env: Readonly<Record<string, string | undefined>>): string => {
  const candidates = [env.GITHUB_TOKEN, env.GH_TOKEN, env.LINEAR_API_KEY]
    .filter((value): value is string => value !== undefined && value.length >= 6)
    .sort((a, b) => b.length - a.length);
  let output = text;
  for (const secret of candidates) {
    output = output.replaceAll(secret, "[REDACTED]");
  }
  return output;
};

/** The GitHub repository the current directory was cloned from, if git can tell. */
const repoFromGitOrigin = async (cwd: string): Promise<string | undefined> => {
  try {
    const origin = await gitTry(["remote", "get-url", "origin"], { cwd });
    return origin.code === 0 ? gitHubSlugFromRemoteUrl(origin.stdout) : undefined;
  } catch {
    // Git is not installed. The preview then reports that the repository is unknown.
    return undefined;
  }
};

export const runPreviewCommand = async (args: readonly string[], options: PreviewCliOptions = {}): Promise<CliResult> => {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;

  try {
    const parsed = parsePreviewArgs(args);
    const loadedConfig = loadRunnerConfig({
      rootDir: cwd,
      allowMissingDefaults: parsed.configPath === undefined,
      ...(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {}),
    });
    if (!loadedConfig.ok) {
      const lines = loadedConfig.issues.map((item) => `[${item.code}] ${item.path || "<root>"}: ${item.message}`);
      return { exitCode: 1, stdout: "", stderr: `${lines.join("\n")}\n` };
    }

    const reviewAppRaw = parsed.reviewApp ?? env.SANDCASTLE_REVIEW_APP ?? env.FACTORY_REVIEW_APP ?? "";
    const reviewCheckRaw = parsed.reviewCheck ?? env.SANDCASTLE_REVIEW_CHECK ?? env.FACTORY_REVIEW_CHECK ?? "";
    const policyOverrides: QueuePolicyOverrides = {
      ...(parsed.ticketFilter !== undefined ? { ticketFilter: parsed.ticketFilter } : {}),
      ...(parsed.stackMode !== undefined ? { stackMode: parsed.stackMode } : {}),
      ...(parsed.maxStacks !== undefined ? { maxStacks: parsed.maxStacks } : {}),
      ...(parsed.maxPullsPerStack !== undefined ? { maxPullsPerStack: parsed.maxPullsPerStack } : {}),
      ...(parsed.lightweightStack !== undefined ? { lightweightStack: parsed.lightweightStack } : {}),
      approval: {
        appSlug: reviewAppRaw.trim() === "" ? null : reviewAppRaw.trim(),
        checkName: reviewCheckRaw.trim() === "" ? DEFAULT_APPROVAL_CHECK_NAME : reviewCheckRaw.trim(),
        required: true,
      },
    };
    const policy = queuePolicyFromConfig(loadedConfig.config, policyOverrides);

    const explicitTicketId = parseTicketIdInput(parsed.issue ?? env.QUEUE_PREVIEW_ISSUE);

    const effectiveConfig =
      parsed.trackerType === undefined
        ? loadedConfig.config
        : {
            ...loadedConfig.config,
            tracker: { ...loadedConfig.config.tracker, type: parsed.trackerType },
          };

    const knownRepo = parsed.repo ?? env.GITHUB_REPOSITORY ?? "";
    const repo =
      knownRepo === "" && options.tracker === undefined && effectiveConfig.tracker.type === "linear"
        ? await repoFromGitOrigin(cwd)
        : parsed.repo;

    const tracker: ReadOnlyIssueTracker =
      options.tracker ??
      createReadOnlyTrackerFromConfig({
        config: effectiveConfig,
        cwd,
        env,
        policy,
        ...(repo !== undefined ? { repo } : {}),
        ...(parsed.teamKey !== undefined ? { teamKey: parsed.teamKey } : {}),
        ...(parsed.directory !== undefined ? { directory: parsed.directory } : {}),
        ...(parsed.defaultBranch !== undefined ? { defaultBranch: { name: parsed.defaultBranch, sha: "0".repeat(40) } } : {}),
        ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      });

    const snapshot = await tracker.readQueueSnapshot({
      explicitTicketId,
      ...(parsed.targetTickets.length > 0 ? { targetTicketIds: parsed.targetTickets } : {}),
      policy,
    });
    const preview = previewQueue(snapshot);

    if (parsed.json) {
      return { exitCode: 0, stdout: formatQueuePreviewJson(preview), stderr: "" };
    }

    const markdown = `${renderQueuePreviewMarkdown(preview)}\n`;
    if (options.writeStepSummary !== undefined) {
      options.writeStepSummary(markdown);
    } else {
      const summaryPath = env.GITHUB_STEP_SUMMARY;
      if (summaryPath !== undefined && summaryPath !== "") {
        appendFileSync(summaryPath, markdown);
      }
    }
    return { exitCode: 0, stdout: markdown, stderr: "" };
  } catch (error: unknown) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, stdout: "", stderr: `${redactSecrets(rawMessage, env)}\n` };
  }
};
