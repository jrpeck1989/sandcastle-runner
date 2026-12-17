/**
 * Strictly read-only `IssueTracker` factory resolving `github-issues`,
 * `linear`, and `local-markdown` adapters from validated runner configuration.
 *
 * Used by `preview` and pre-claim inspection to guarantee zero remote or disk
 * mutations across every supported tracker.
 */
import { resolve } from "node:path";
import type { ResolvedRunnerConfig } from "../core/config-schema.ts";
import {
  queuePolicyFromConfig,
  resolveDoneLabel,
  type QueuePolicy,
  type ReadOnlyIssueTracker,
} from "../core/issue-tracker.ts";
import { parseRepositorySlug } from "../core/queue-preview.ts";
import { createGitHubReadOnlyTransport } from "./github-http.ts";
import { createReadOnlyGitHubIssueTracker } from "./github-issues-tracker.ts";
import { createLinearReadOnlyTransport } from "./linear-http.ts";
import { createReadOnlyLinearIssueTracker, type DefaultBranchRef } from "./linear-tracker.ts";
import { createReadOnlyLocalMarkdownTracker } from "./local-markdown-tracker.ts";

export interface ReadOnlyTrackerFactoryOptions {
  readonly config: Pick<ResolvedRunnerConfig, "tracker" | "stack">;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly policy?: QueuePolicy;
  readonly repo?: string;
  readonly teamKey?: string;
  readonly directory?: string;
  readonly defaultBranch?: DefaultBranchRef;
  readonly fetchFn?: typeof fetch;
}

/**
 * Instantiates a strictly read-only `IssueTracker` matching `config.tracker.type`.
 */
export const createReadOnlyTrackerFromConfig = (
  options: ReadOnlyTrackerFactoryOptions,
): ReadOnlyIssueTracker => {
  const { config, cwd, env } = options;
  const policy = options.policy ?? queuePolicyFromConfig(config);

  switch (config.tracker.type) {
    case "github-issues": {
      const token = (env.GITHUB_TOKEN ?? env.GH_TOKEN ?? "").trim();
      if (token === "") {
        throw new Error("Set GITHUB_TOKEN or GH_TOKEN to a read-only token before running preview.");
      }
      const repo = parseRepositorySlug(options.repo ?? env.GITHUB_REPOSITORY);
      const get = createGitHubReadOnlyTransport(token, options.fetchFn);
      return createReadOnlyGitHubIssueTracker({ repo, get, policy });
    }

    case "linear": {
      const apiKey = (env.LINEAR_API_KEY ?? "").trim();
      if (apiKey === "") {
        throw new Error("Set LINEAR_API_KEY in the host environment before running preview against Linear.");
      }
      const teamKeyRaw = options.teamKey ?? config.tracker.teamKey ?? env.LINEAR_TEAM_KEY;
      const teamKey = teamKeyRaw !== undefined && teamKeyRaw.trim() !== "" ? teamKeyRaw.trim() : undefined;
      const request = createLinearReadOnlyTransport(
        apiKey,
        options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {},
      );
      return createReadOnlyLinearIssueTracker({
        ...(teamKey !== undefined ? { teamKey } : {}),
        request,
        policy,
        doneLabel: resolveDoneLabel(config.tracker),
        ...(options.defaultBranch !== undefined ? { defaultBranch: options.defaultBranch } : {}),
      });
    }

    case "local-markdown": {
      const dirInput = options.directory ?? config.tracker.directory ?? "tickets";
      const directory = resolve(cwd, dirInput);
      return createReadOnlyLocalMarkdownTracker({
        directory,
        policy,
        ...(options.defaultBranch !== undefined ? { defaultBranch: options.defaultBranch } : {}),
      });
    }
  }
};
