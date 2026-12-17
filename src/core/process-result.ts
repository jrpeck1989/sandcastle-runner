/**
 * Shared pure result type for local subprocess and verification command runs.
 * Lives in `src/core/` so both pure outcome classifiers and process adapters
 * agree on one shape without duplicating definitions.
 */

export type ProcessSettlement = "close" | "grace" | "error";

export interface ProcessResult {
  /** Non-blank lines from standard output and standard error, in arrival order. */
  readonly lines: readonly string[];
  readonly exitCode: number | undefined;
  readonly timedOut: boolean;
  /** How the process settled: normal pipe close, grace-period pipe drop, or spawn error. */
  readonly settlement?: ProcessSettlement;
  /** True when the process settled via the pipe-drain grace timer (e.g. a detached descendant held stdout/stderr open). */
  readonly settledByGrace?: boolean;
  /** Set when the process could not be started. */
  readonly error?: string;
}
