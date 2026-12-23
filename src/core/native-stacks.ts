/**
 * Opt-in registration of runner pull requests as GitHub Native Stacks.
 *
 * Plans from a queue snapshot plus the stacks GitHub reports, so repeated passes
 * converge on the same stacks and a lost response can be retried safely. Enforces
 * `maxStacks` and `maxPullsPerStack` again at registration time; the queue ladder
 * already enforces them before a ticket is claimed.
 *
 * Pure core module: all I/O goes through the `GitHubStackRegistrar` port.
 */
import { errorMessage } from "./bounded-sandbox.ts";
import { pullRepositoryOf, type PullSnapshot } from "./issue-tracker.ts";
import { buildStacks, loaded, ticketIdOfBranch, type NativeStack, type PullRequestRecord } from "./pull-evidence.ts";

/** Narrow port over GitHub's stacked pull request REST API. It has no way to merge. */
export interface GitHubStackRegistrar {
  listStacks(): Promise<readonly NativeStack[]>;
  /** Creates a stack from at least two open PRs, bottom to top. */
  createStack(pullNumbers: readonly number[]): Promise<NativeStack>;
  /** Appends open PRs above the stack's current top, bottom to top. */
  addToStack(stackNumber: number, pullNumbers: readonly number[]): Promise<NativeStack>;
}

/** Open PRs the runner owns: named for a ticket and opened from this repository. */
export const openRunnerPulls = (snapshot: PullSnapshot): readonly PullRequestRecord[] => {
  if (snapshot.pulls.status === "missing") return [];
  const repository = pullRepositoryOf(snapshot);
  const unique = new Map(snapshot.pulls.value.map((pr) => [pr.number, pr]));
  return [...unique.values()].filter(
    (pr) =>
      pr.state === "open" &&
      pr.headRepo?.toLowerCase() === repository &&
      ticketIdOfBranch(pr.headRef, snapshot.policy.branchPrefix) !== null,
  );
};

export type StackRefusalCode = "max-stacks-reached" | "max-pulls-per-stack-reached" | "stack-mismatch";

export type StackRegistration =
  | { readonly status: "created" | "extended" | "reused"; readonly stackNumber: number; readonly pulls: readonly number[] }
  | { readonly status: "refused"; readonly code: StackRefusalCode; readonly detail: string; readonly pulls: readonly number[] }
  /** GitHub rejected or dropped the request. The next pass tries again. */
  | { readonly status: "failed"; readonly detail: string; readonly pulls: readonly number[] };

type StackPlan =
  | { readonly action: "create" }
  | { readonly action: "extend"; readonly stackNumber: number; readonly add: readonly number[] }
  | { readonly action: "reuse"; readonly stackNumber: number }
  | { readonly action: "mismatch"; readonly detail: string };

const listPulls = (pulls: readonly number[]): string => pulls.map((pull) => `#${pull}`).join(", ");

const planChain = (chain: readonly number[], stacks: readonly NativeStack[]): StackPlan => {
  const holders = stacks.filter((stack) => stack.pulls.some((member) => chain.includes(member.number)));
  const [holder] = holders;
  if (holder === undefined) return { action: "create" };
  if (holders.length > 1) {
    return { action: "mismatch", detail: `PRs ${listPulls(chain)} are split across stacks ${listPulls(holders.map((s) => s.number))}` };
  }
  // Merged layers stay in a GitHub stack, so only its open members are compared with the open chain.
  const open = holder.pulls.filter((member) => member.state === "open").map((member) => member.number);
  if (open.some((pull, index) => index < chain.length && pull !== chain[index])) {
    return {
      action: "mismatch",
      detail: `GitHub stack #${holder.number} holds ${listPulls(open)}, but the PR bases form ${listPulls(chain)}`,
    };
  }
  const add = chain.slice(open.length);
  return add.length === 0
    ? { action: "reuse", stackNumber: holder.number }
    : { action: "extend", stackNumber: holder.number, add };
};

const REGISTRATION_TRIES = 3;

/** Re-reads GitHub's stacks before every try, so a conflict or a lost response never registers a PR twice. */
const registerChain = async (registrar: GitHubStackRegistrar, pulls: readonly number[]): Promise<StackRegistration> => {
  let detail = "";
  for (let tries = 0; tries < REGISTRATION_TRIES; tries += 1) {
    try {
      const plan = planChain(pulls, await registrar.listStacks());
      switch (plan.action) {
        case "mismatch":
          return { status: "refused", code: "stack-mismatch", detail: plan.detail, pulls };
        case "reuse":
          return { status: "reused", stackNumber: plan.stackNumber, pulls };
        case "create":
          return { status: "created", stackNumber: (await registrar.createStack(pulls)).number, pulls };
        case "extend":
          await registrar.addToStack(plan.stackNumber, plan.add);
          return { status: "extended", stackNumber: plan.stackNumber, pulls };
      }
    } catch (error) {
      detail = errorMessage(error);
    }
  }
  return { status: "failed", detail, pulls };
};

/** Registers every chain of two or more open runner PRs, oldest chain first. */
export const syncNativeStacks = async (input: {
  readonly registrar: GitHubStackRegistrar;
  readonly snapshot: PullSnapshot;
}): Promise<readonly StackRegistration[]> => {
  const { registrar, snapshot } = input;
  if (snapshot.policy.stackMode !== "github-native" || snapshot.defaultBranch.status === "missing") return [];
  const pulls = openRunnerPulls(snapshot);
  const { stacks: chains } = buildStacks(pulls, loaded([]), snapshot.defaultBranch.value.name, new Map(), "branch");

  const { maxStacks, maxPullsPerStack } = snapshot.policy;
  const results: StackRegistration[] = [];
  for (const [index, chain] of chains.entries()) {
    const { layers } = chain;
    // GitHub needs at least two PRs to form a stack; a fork or wrong base is the restack pass's job.
    if (layers.length < 2 || chain.broken !== null) continue;
    if (layers.length > maxPullsPerStack) {
      const detail = `${layers.length} PRs are stacked; stack.maxPullsPerStack is ${maxPullsPerStack}`;
      results.push({ status: "refused", code: "max-pulls-per-stack-reached", detail, pulls: layers });
    } else if (index >= maxStacks) {
      const detail = `${index} older stacks are open; stack.maxStacks is ${maxStacks}`;
      results.push({ status: "refused", code: "max-stacks-reached", detail, pulls: layers });
    } else {
      results.push(await registerChain(registrar, layers));
    }
  }
  return results;
};
