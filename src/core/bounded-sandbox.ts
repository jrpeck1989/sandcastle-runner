/**
 * Runs one sandboxed task through three bounded phases (setup, execution,
 * teardown + forced fallback cleanup) and classifies what happened.
 * Pure core: all I/O sits behind `RunBoundedSandboxDeps`.
 */

export type SandboxRunOutcome = "succeeded" | "setup-failed" | "timed-out" | "task-failed";

export type TeardownReport =
  | { readonly status: "clean" }
  | { readonly status: "skipped"; readonly reason: string }
  | {
      readonly status: "failed";
      readonly error: string;
      readonly fallbackCleanup: "clean" | "failed";
      readonly fallbackError?: string;
    };

export interface PhaseLimits {
  readonly setupMs: number;
  readonly taskMs: number;
  readonly teardownMs: number;
}

export interface SandboxTimings {
  readonly setupMs: number;
  readonly executionMs?: number;
  readonly teardownMs?: number;
}

export interface SandboxExecutionReport {
  /** True when the task completed as expected. */
  readonly completed: boolean;
  readonly completionSignal?: string;
  readonly exitCode?: number | undefined;
}

export interface BoundedSandboxResult {
  readonly outcome: SandboxRunOutcome;
  readonly completionSignal?: string;
  readonly exitCode?: number | undefined;
  readonly timings: SandboxTimings;
  readonly teardown: TeardownReport;
  readonly diagnostics: readonly string[];
}

/** A started sandbox ready to execute one bounded task and verify teardown. */
export interface BoundedSandboxSession {
  readonly execute: (signal: AbortSignal) => Promise<SandboxExecutionReport>;
  /** Normal teardown through the sandbox runtime, verified afterwards. */
  readonly teardown: (signal: AbortSignal) => Promise<void>;
  /** Last-resort removal of container, worktree, and branch after a failed teardown. */
  readonly forceCleanup: () => Promise<void>;
}

export interface RunBoundedSandboxDeps {
  readonly setup: (signal: AbortSignal) => Promise<BoundedSandboxSession>;
  readonly now: () => number;
  readonly limits: PhaseLimits;
}

const formatDuration = (ms: number): string => (ms < 1_000 ? `${ms}ms` : `${ms / 1_000}s`);

export class DeadlineExceeded extends Error {
  constructor(phase: string, limitMs: number) {
    super(`${phase} exceeded its ${formatDuration(limitMs)} limit`);
    this.name = "DeadlineExceeded";
  }
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Runs `work` with an `AbortSignal` that fires after `limitMs`, and rejects
 * with `DeadlineExceeded` at the deadline even if `work` ignores the signal.
 */
export const withDeadline = async <T>(
  phase: string,
  limitMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new DeadlineExceeded(phase, limitMs);
      controller.abort(error);
      reject(error);
    }, limitMs);
  });
  try {
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const timed = async <T>(now: () => number, work: () => Promise<T>): Promise<{ readonly value: T; readonly ms: number }> => {
  const start = now();
  const value = await work();
  return { value, ms: now() - start };
};

export const SETUP_FAILED_TEARDOWN = "setup failed; partly started sandbox was cleaned up before execution";

const teardownAndReport = async (session: BoundedSandboxSession, limitMs: number): Promise<TeardownReport> => {
  try {
    await withDeadline("teardown", limitMs, (signal) => session.teardown(signal));
    return { status: "clean" };
  } catch (error) {
    const message = errorMessage(error);
    try {
      await withDeadline("fallback cleanup", limitMs, () => session.forceCleanup());
      return { status: "failed", error: message, fallbackCleanup: "clean" };
    } catch (fallbackError) {
      return {
        status: "failed",
        error: message,
        fallbackCleanup: "failed",
        fallbackError: errorMessage(fallbackError),
      };
    }
  }
};

export const runBoundedSandbox = async (deps: RunBoundedSandboxDeps): Promise<BoundedSandboxResult> => {
  const { limits, now } = deps;
  const diagnostics: string[] = [];

  const setupStart = now();
  let session: BoundedSandboxSession;
  try {
    session = await withDeadline("setup", limits.setupMs, (signal) => deps.setup(signal));
  } catch (error) {
    return {
      outcome: "setup-failed",
      timings: { setupMs: now() - setupStart },
      teardown: { status: "skipped", reason: SETUP_FAILED_TEARDOWN },
      diagnostics: [`Setup failed: ${errorMessage(error)}`],
    };
  }
  const setupMs = now() - setupStart;

  const execStart = now();
  let outcome: SandboxRunOutcome;
  let completionSignal: string | undefined;
  let exitCode: number | undefined;
  try {
    const report = await withDeadline("task", limits.taskMs, (signal) => session.execute(signal));
    completionSignal = report.completionSignal;
    exitCode = report.exitCode;
    outcome = report.completed ? "succeeded" : "task-failed";
    if (!report.completed) {
      diagnostics.push("Task failed: the sandboxed task stopped without completing.");
    }
  } catch (error) {
    if (error instanceof DeadlineExceeded) {
      outcome = "timed-out";
      diagnostics.push(`Task timed out: ${error.message}.`);
    } else {
      outcome = "task-failed";
      diagnostics.push(`Task failed: ${errorMessage(error)}`);
    }
  }
  const executionMs = now() - execStart;

  const { value: teardown, ms: teardownMs } = await timed(now, () => teardownAndReport(session, limits.teardownMs));
  if (teardown.status === "failed") {
    diagnostics.push(`Teardown failed: ${teardown.error}`);
    if (teardown.fallbackCleanup === "failed") {
      diagnostics.push(`Fallback cleanup also failed: ${teardown.fallbackError ?? "unknown error"}.`);
    }
  }

  return {
    outcome,
    ...(completionSignal !== undefined ? { completionSignal } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    timings: { setupMs, executionMs, teardownMs },
    teardown,
    diagnostics,
  };
};
