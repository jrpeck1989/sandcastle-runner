/**
 * The two GitHub Actions stages that work through a stack queue once a ticket
 * is settled. Neither runs candidate code or a model.
 *
 * - `drain` holds the same token class as Publish. It records the ticket's
 *   budget, restacks, registers stacks, and checks whether a ticket can run.
 * - `continue-drain` holds only an actions-write token. It starts the consumer
 *   workflow again, so the next ticket passes through every separate job.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitHttpAuthEnv } from "../adapters/candidate-bundle.ts";
import { createGitRepairStateStore } from "../adapters/git-repair-state-store.ts";
import { createGitRestacker } from "../adapters/git-restack.ts";
import { ORCHESTRATOR_GIT_FLAGS } from "../adapters/git-workspace.ts";
import { git } from "../adapters/git.ts";
import { createGitHubHttpClient, GITHUB_API_BASE } from "../adapters/github-http.ts";
import {
  createGitHubChangeRequestReader,
  createGitHubPullBaseEditor,
  createGitHubStackRegistrar,
} from "../adapters/github-stacks.ts";
import { removeTree } from "../adapters/remove-tree.ts";
import type { CliResult } from "../cli/index.ts";
import { writeRunSummary } from "../cli/run-output.ts";
import { errorCommand, type DeliveryPlanRecord } from "../core/action-stages.ts";
import { errorMessage } from "../core/bounded-sandbox.ts";
import type { ResolvedRunnerConfig } from "../core/config-schema.ts";
import type { IssueTracker, QueuePolicy } from "../core/issue-tracker.ts";
import { branchForTicket } from "../core/pull-evidence.ts";
import { emptyRepairState } from "../core/repair-state.ts";
import {
  DRAIN_COUNT_INPUT,
  followUpInputs,
  parseCallerWorkflow,
  recordDelivery,
  renderDrainSummary,
  stopAfterDelivery,
  type DrainDelivery,
} from "../core/stack-drain.ts";
import { createStackQueue, ticketLimitOf } from "../core/stack-queue.ts";
import { NO_CHECKPOINTS, remoteHasBranch } from "./stack-plan.ts";

type HostEnv = Readonly<Record<string, string | undefined>>;

export interface DrainOptions {
  readonly env: HostEnv;
  readonly config: ResolvedRunnerConfig;
  readonly policy: QueuePolicy;
  readonly plan: DeliveryPlanRecord;
  readonly policyDigest: string;
  readonly token: string;
  readonly repo: string;
  readonly remoteUrl: string;
  readonly tracker: IssueTracker;
  /** Tickets earlier runs of this drain ran, or null when this run started the drain. */
  readonly priorCount: number | null;
  readonly explicitTicket: boolean;
  /** How this run's ticket ended. Ignored when the run started none. */
  readonly delivery: DrainDelivery;
  readonly secrets: readonly string[];
  readonly runUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly writeOutputs: (outputs: Readonly<Record<string, string>>) => void;
}

export const runDrain = async (options: DrainOptions): Promise<CliResult> => {
  const { env, config, policy, plan, token, repo, tracker, priorCount, secrets, fetchFn, writeOutputs } = options;
  const delivery = plan.shouldRun ? options.delivery : null;
  const count = (priorCount ?? 0) + (delivery === null ? 0 : 1);
  const limit = ticketLimitOf(config);
  const gitEnv = gitHttpAuthEnv(token, options.remoteUrl);

  const workDir = mkdtempSync(join(tmpdir(), "sandcastle-drain-"));
  try {
    // Objects only: nothing from the repository is checked out, so none of it can run here.
    const repoDir = join(workDir, "repo");
    await git([...ORCHESTRATOR_GIT_FLAGS, "clone", "--quiet", "--no-checkout", options.remoteUrl, repoDir], { cwd: workDir, env: gitEnv });
    const repairStates = createGitRepairStateStore({ repoDir, gitEnv });

    if (delivery !== null) {
      if (plan.ticketId === undefined || plan.stackWork === undefined) {
        throw new Error("the delivery plan does not say what this run worked on");
      }
      const state = (await repairStates.load(repo, plan.ticketId)) ?? emptyRepairState(repo, plan.ticketId);
      await repairStates.save(recordDelivery(state, plan.stackWork, delivery));
    }

    const finish = (
      input: Omit<Parameters<typeof renderDrainSummary>[0], "secrets">,
      result: { readonly exitCode: number; readonly stdout?: string },
    ): CliResult => {
      const markdown = renderDrainSummary({ ...input, secrets });
      writeOutputs({
        continue: input.next === null ? "false" : "true",
        drain_count: String(count),
        outcome: input.stop?.stop ?? "continue",
      });
      writeRunSummary(markdown, { env });
      return { exitCode: result.exitCode, stdout: `${result.stdout ?? ""}${markdown}`, stderr: "" };
    };

    const ended = stopAfterDelivery({ delivery, explicitTicket: options.explicitTicket, followUp: priorCount !== null });
    if (ended !== null) return finish({ restacks: [], parked: [], next: null, stop: ended }, { exitCode: 0 });

    const api = { repo, client: createGitHubHttpClient(token, fetchFn) };
    const queue = createStackQueue({
      config,
      policy,
      repositoryId: repo,
      policyDigest: options.policyDigest,
      checkpoints: NO_CHECKPOINTS,
      repairStates,
      changeRequests: createGitHubChangeRequestReader(api),
      restacker: createGitRestacker({ repoDir, gitEnv }),
      branchExists: (issue) => remoteHasBranch(repoDir, branchForTicket(String(issue), policy.branchPrefix), gitEnv),
      tracker,
      target: tracker,
      registrar: createGitHubStackRegistrar(api),
      pullBases: createGitHubPullBaseEditor(api),
      secrets,
      ...(options.runUrl === undefined ? {} : { runUrl: options.runUrl }),
    });
    const { restacks, parked } = queue;
    try {
      const next = await queue.advance(
        count >= limit ? { limitReached: `this drain has run ${count} of ${limit} ticket(s) (stack.maxTicketsPerDrain); start a new run to continue` } : {},
      );
      if (next.kind === "stop") return finish({ restacks, parked, next: null, stop: next }, { exitCode: 0 });
      return finish({ restacks, parked, next: { displayId: next.work.ticket.displayId, count, limit }, stop: null }, { exitCode: 0 });
    } catch (error) {
      const detail = errorMessage(error);
      return finish(
        { restacks, parked, next: null, stop: { stop: "host-fault", detail } },
        { exitCode: 1, stdout: errorCommand(`The stack drain stopped: ${detail}`) },
      );
    }
  } finally {
    removeTree(workDir);
  }
};

const SETUP_HELP = "See docs/native-stacks.md, \"Draining in GitHub Actions\".";

const whyNotStarted = (status: number, message: string, inputs: readonly string[]): string => {
  if (status === 403 || status === 404) {
    return `GitHub refused (HTTP ${String(status)}). Give the delivery GitHub App the "Actions: Read and write" permission, and accept it on the installation.`;
  }
  if (status === 422) {
    return `GitHub rejected the request${message === "" ? "" : ` (${message})`}. The calling workflow needs a workflow_dispatch trigger that declares these inputs: ${inputs.join(", ")}.`;
  }
  return `GitHub returned HTTP ${String(status)}${message === "" ? "" : `: ${message}`}.`;
};

export interface ContinueDrainOptions {
  readonly token: string;
  readonly repo: string;
  readonly defaultBranch: string;
  readonly workflowRef: string | undefined;
  readonly count: number;
  /** `toJSON(github.event.inputs)` of this run. */
  readonly originalInputs: unknown;
  readonly fetchFn?: typeof fetch;
}

/** Starts the consumer workflow again. Its run passes through every job and check, as any other run does. */
export const continueDrain = async (options: ContinueDrainOptions): Promise<CliResult> => {
  const { token, repo, defaultBranch, workflowRef, count, originalInputs, fetchFn } = options;
  const failed = (reason: string): CliResult => ({
    exitCode: 1,
    stdout: errorCommand(`The drain could not start its next run. This run's own ticket is not affected. ${reason} ${SETUP_HELP}`),
    stderr: "",
  });
  if (token === "") {
    return failed(
      'No actions-write token could be created. Give the delivery GitHub App the "Actions: Read and write" permission, and accept it on the installation.',
    );
  }
  const workflow = parseCallerWorkflow(workflowRef, repo, defaultBranch);
  if (!workflow.ok) return failed(`${workflow.reason}.`);
  const inputs = followUpInputs(originalInputs, count);
  const response = await createGitHubHttpClient(token, fetchFn).request(
    "POST",
    `${GITHUB_API_BASE}/repos/${repo}/actions/workflows/${workflow.file}/dispatches`,
    { ref: workflow.ref, inputs },
  );
  if (response.status !== 204 && response.status !== 200) {
    const body = response.body as { readonly message?: unknown } | null;
    return failed(whyNotStarted(response.status, typeof body?.message === "string" ? body.message : "", Object.keys(inputs)));
  }
  return { exitCode: 0, stdout: `Started ${workflow.file} again with ${DRAIN_COUNT_INPUT}=${String(count)}.\n`, stderr: "" };
};
