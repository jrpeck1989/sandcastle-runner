/**
 * Shared process execution result type and pure verification check classification.
 *
 * The verification check runs on a clean, git-less copy of the exact commit to
 * publish. If any file from that commit was changed or deleted in the copy by
 * the time the check finished, the command did not verify that commit and is
 * reported as a distinct `tampered` outcome rather than a generic failure.
 */

/** Captured result of running one command (in a container or local process). */
export interface ProcessResult {
  /** Non-blank lines from standard output and standard error, in arrival order. */
  readonly lines: readonly string[];
  readonly exitCode: number | undefined;
  readonly timedOut: boolean;
  /** Set when the process could not be started. */
  readonly error?: string;
  /** True when the process settled via the pipe-drain grace timer (e.g. a detached descendant held stdout/stderr open). */
  readonly settledByGrace?: boolean;
}

export type CheckOutcome =
  | { readonly status: "passed" }
  | { readonly status: "failed"; readonly detail: string }
  | {
      readonly status: "tampered";
      readonly changedFiles: readonly string[];
      readonly exitCode: number | undefined;
      readonly detail: string;
    }
  | { readonly status: "timed-out" }
  | { readonly status: "not-run"; readonly reason: string };

const TAIL_LINES = 20;
const MAX_LISTED_FILES = 10;

/**
 * Classifies one verification check execution from the process result and the
 * list of committed files that changed or disappeared in the check copy.
 */
export const checkOutcome = (
  command: string,
  run: ProcessResult,
  changed: readonly string[] = [],
): CheckOutcome => {
  if (run.timedOut) return { status: "timed-out" };
  if (run.error !== undefined) return { status: "not-run", reason: run.error };
  if (changed.length > 0) {
    const more = changed.length - MAX_LISTED_FILES;
    const listed = `${changed.slice(0, MAX_LISTED_FILES).join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}`;
    return {
      status: "tampered",
      changedFiles: [...changed],
      exitCode: run.exitCode,
      detail: `files from the commit were changed or deleted in the check's copy while \`${command}\` ran, so its result (exit code ${String(run.exitCode ?? "unknown")}) does not describe the commit: ${listed}`,
    };
  }
  if (run.exitCode === 0) return { status: "passed" };
  const tail = run.lines.slice(-TAIL_LINES).join("\n");
  return {
    status: "failed",
    detail: `\`${command}\` exited with code ${String(run.exitCode ?? "unknown")}${tail === "" ? "" : `:\n${tail}`}`,
  };
};
