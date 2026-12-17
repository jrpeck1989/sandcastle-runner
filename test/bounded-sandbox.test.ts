import { describe, expect, it } from "vitest";
import {
  DeadlineExceeded,
  runBoundedSandbox,
  SETUP_FAILED_TEARDOWN,
  withDeadline,
  type BoundedSandboxSession,
  type PhaseLimits,
} from "../src/core/bounded-sandbox.ts";

const limits: PhaseLimits = { setupMs: 200, taskMs: 200, teardownMs: 200 };

describe("bounded sandbox execution and deadlines", () => {
  it("runs setup, execute, and clean teardown and reports timings", async () => {
    let ticks = 0;
    const now = () => {
      ticks += 10;
      return ticks;
    };
    const session: BoundedSandboxSession = {
      execute: () => Promise.resolve({ completed: true, completionSignal: "DONE", exitCode: 0 }),
      teardown: () => Promise.resolve(),
      forceCleanup: () => Promise.reject(new Error("should not call forceCleanup")),
    };

    const result = await runBoundedSandbox({
      setup: () => Promise.resolve(session),
      now,
      limits,
    });

    expect(result.outcome).toBe("succeeded");
    expect(result.completionSignal).toBe("DONE");
    expect(result.teardown).toEqual({ status: "clean" });
    expect(result.timings).toEqual({ setupMs: 10, executionMs: 10, teardownMs: 10 });
  });

  it("skips teardown when setup fails", async () => {
    const result = await runBoundedSandbox({
      setup: () => Promise.reject(new Error("image missing")),
      now: () => 0,
      limits,
    });

    expect(result.outcome).toBe("setup-failed");
    expect(result.teardown).toEqual({ status: "skipped", reason: SETUP_FAILED_TEARDOWN });
    expect(result.diagnostics[0]).toContain("image missing");
  });

  it("cuts off hung execution via withDeadline and still runs teardown", async () => {
    let teardownCalled = false;
    let signalAborted = false;
    const session: BoundedSandboxSession = {
      execute: (signal) =>
        new Promise(() => {
          signal.addEventListener("abort", () => {
            signalAborted = true;
          });
        }),
      teardown: () => {
        teardownCalled = true;
        return Promise.resolve();
      },
      forceCleanup: () => Promise.resolve(),
    };

    const result = await runBoundedSandbox({
      setup: () => Promise.resolve(session),
      now: () => Date.now(),
      limits: { setupMs: 200, taskMs: 40, teardownMs: 200 },
    });

    expect(result.outcome).toBe("timed-out");
    expect(signalAborted).toBe(true);
    expect(teardownCalled).toBe(true);
    expect(result.teardown).toEqual({ status: "clean" });
  });

  it("invokes forceCleanup fallback when normal teardown fails and reports both clean and failed fallbacks", async () => {
    let fallbackCalled = false;
    const cleanFallback = await runBoundedSandbox({
      setup: () =>
        Promise.resolve({
          execute: () => Promise.resolve({ completed: true }),
          teardown: () => Promise.reject(new Error("container leftover")),
          forceCleanup: () => {
            fallbackCalled = true;
            return Promise.resolve();
          },
        }),
      now: () => 0,
      limits,
    });

    expect(fallbackCalled).toBe(true);
    expect(cleanFallback.outcome).toBe("succeeded");
    expect(cleanFallback.teardown).toEqual({
      status: "failed",
      error: "container leftover",
      fallbackCleanup: "clean",
    });

    const failedFallback = await runBoundedSandbox({
      setup: () =>
        Promise.resolve({
          execute: () => Promise.resolve({ completed: true }),
          teardown: () => Promise.reject(new Error("container leftover")),
          forceCleanup: () => Promise.reject(new Error("permission denied")),
        }),
      now: () => 0,
      limits,
    });

    expect(failedFallback.teardown).toEqual({
      status: "failed",
      error: "container leftover",
      fallbackCleanup: "failed",
      fallbackError: "permission denied",
    });
  });

  it("rejects with DeadlineExceeded even when work ignores AbortSignal", async () => {
    await expect(withDeadline("probe", 30, () => new Promise(() => undefined))).rejects.toBeInstanceOf(DeadlineExceeded);
  });
});
