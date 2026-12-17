/**
 * Pure non-force publish planning and remote push outcome classification.
 *
 * Nothing here forces a push. Push failures distinguish actual remote-tip
 * movement (`remote-changed`) from permission / branch-protection / hook
 * refusals (`push-refused`) and network / unreachable-remote failures
 * (`remote-unreachable`).
 */
import { shortSha } from "./primitives.ts";

export type PublishRejection =
  | "remote-changed"
  | "push-refused"
  | "remote-unreachable"
  | "history-rewritten"
  | "branch-renamed";

export type PublishResult =
  | { readonly status: "pushed" }
  | { readonly status: "up-to-date" }
  | {
      readonly status: "rejected";
      readonly code: PublishRejection;
      readonly detail: string;
      /** Unique, non-overwritten quarantine ref where rejected commits were preserved, when applicable. */
      readonly quarantineRef?: string;
    };

export type RemoteTipRead =
  | { readonly ok: true; readonly tip: string | null }
  | { readonly ok: false; readonly error: string };

export type PublishBranchOutcome =
  | { readonly kind: "ok" }
  | { readonly kind: "history-rewritten"; readonly quarantineRef?: string }
  | { readonly kind: "branch-renamed"; readonly actualBranch: string | null; readonly quarantineRef?: string };

export interface PublishFacts {
  readonly branch: string;
  /** The commit the run checked and wants on the remote branch (or startTip if renamed with no commits). */
  readonly tip: string;
  /** What the remote branch held when this run last read or wrote it. Null when it did not exist. */
  readonly expected: string | null;
  /** The remote branch read just now, or why it could not be read. */
  readonly remote: RemoteTipRead;
  readonly branchOutcome: PublishBranchOutcome;
}

export type PublishPlan = { readonly action: "push" } | { readonly action: "none"; readonly result: PublishResult };

const short = (sha: string | null): string => (sha === null ? "no branch" : shortSha(sha));

const rejected = (code: PublishRejection, detail: string, quarantineRef?: string): PublishPlan => ({
  action: "none",
  result: { status: "rejected", code, detail, ...(quarantineRef === undefined ? {} : { quarantineRef }) },
});

export const planPublish = ({ branch, tip, expected, remote, branchOutcome }: PublishFacts): PublishPlan => {
  if (!remote.ok) {
    return rejected(
      "remote-unreachable",
      `the orchestrator could not read ${branch} on the remote, so nothing was pushed: ${remote.error}. The commits are kept in the orchestrator's clone, and the next run there carries them forward`,
    );
  }
  if (remote.tip !== expected) {
    return rejected(
      "remote-changed",
      `the remote branch ${branch} changed during the run: expected ${short(expected)}, found ${short(remote.tip)}; nothing was pushed over it`,
    );
  }
  if (branchOutcome.kind === "branch-renamed") {
    const target = branchOutcome.actualBranch === null ? "a detached HEAD" : `branch ${branchOutcome.actualBranch}`;
    const saved =
      branchOutcome.quarantineRef === undefined
        ? ""
        : ` Its commits were preserved at ${branchOutcome.quarantineRef}.`;
    return rejected(
      "branch-renamed",
      `the agent renamed or switched off ${branch} to ${target}; nothing was pushed.${saved}`,
      branchOutcome.quarantineRef,
    );
  }
  if (branchOutcome.kind === "history-rewritten") {
    const saved =
      branchOutcome.quarantineRef === undefined
        ? ""
        : ` Its commits were preserved at ${branchOutcome.quarantineRef}.`;
    return rejected(
      "history-rewritten",
      `the agent rewrote the history of ${branch}: ${short(tip)} no longer keeps the commit the run started from on its first-parent lineage; nothing was pushed.${saved}`,
      branchOutcome.quarantineRef,
    );
  }
  if (remote.tip === tip) return { action: "none", result: { status: "up-to-date" } };
  return { action: "push" };
};

export interface PushContext {
  readonly expected: string | null;
  readonly remoteAfter?: RemoteTipRead;
}

const REMOTE_CHANGED_PATTERN =
  /\[rejected\][^\n]*\((?:non-fast-forward|fetch first|stale info|already exists)\)|\b(?:non-fast-forward|fetch first|stale info)\b/i;

const PUSH_REFUSED_PATTERN =
  /\[remote rejected\]|pre-receive hook declined|protected branch|hook declined|GH006|GH013|repository rule violations|deny updating|prohibited by|permission to [^\n]+ denied|permission denied|authentication failed|write access to repository not granted|returned error:\s*40[13]|not permitted|could not read username|access denied/i;

const REMOTE_UNREACHABLE_PATTERN =
  /could not resolve host|connection refused|connection timed out|network is unreachable|could not read from remote repository|does not appear to be a git repository|failed to connect|operation timed out|temporary failure in name resolution|unable to access/i;

/**
 * Classifies the outcome of a non-force `git push`, distinguishing remote-tip
 * movement (`remote-changed`) from permission / branch-rule / hook refusals
 * (`push-refused`) and unreachable-remote failures (`remote-unreachable`).
 */
export const pushOutcome = (
  branch: string,
  push: { readonly code: number; readonly stderr: string },
  context?: PushContext,
): PublishResult => {
  if (push.code === 0) return { status: "pushed" };

  const message = push.stderr.trim() || `exit code ${String(push.code)}`;

  if (context?.remoteAfter !== undefined) {
    if (!context.remoteAfter.ok) {
      return {
        status: "rejected",
        code: "remote-unreachable",
        detail: `could not reach the remote while pushing ${branch}: ${message} (re-check failed: ${context.remoteAfter.error})`,
      };
    }
    if (context.remoteAfter.tip !== context.expected) {
      return {
        status: "rejected",
        code: "remote-changed",
        detail: `the remote branch ${branch} changed during the push: expected ${short(context.expected)}, found ${short(context.remoteAfter.tip)} (${message})`,
      };
    }
  }

  if (REMOTE_CHANGED_PATTERN.test(push.stderr)) {
    return {
      status: "rejected",
      code: "remote-changed",
      detail: `the remote branch ${branch} moved before the push completed: ${message}`,
    };
  }

  if (PUSH_REFUSED_PATTERN.test(push.stderr)) {
    return {
      status: "rejected",
      code: "push-refused",
      detail: `the remote refused the push of ${branch} due to permissions, hooks, or branch rules: ${message}`,
    };
  }

  if (REMOTE_UNREACHABLE_PATTERN.test(push.stderr)) {
    return {
      status: "rejected",
      code: "remote-unreachable",
      detail: `the remote could not be reached while pushing ${branch}: ${message}`,
    };
  }

  return {
    status: "rejected",
    code: "push-refused",
    detail: `the remote refused the push of ${branch}: ${message}`,
  };
};
