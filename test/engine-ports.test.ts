import { describe, expect, it } from "vitest";
import {
  buildRecoveryBranchName,
  createRecordingNotifier,
  fixedClock,
  noopNotifier,
  systemClock,
} from "../src/core/engine-ports.ts";

describe("engine ports helpers", () => {
  it("provides deterministic fixedClock and monotonic systemClock", () => {
    const clock = fixedClock("2026-12-17T12:00:00.000Z");
    expect(clock.nowIso()).toBe("2026-12-17T12:00:00.000Z");
    expect(clock.nowMs()).toBe(Date.parse("2026-12-17T12:00:00.000Z"));
    expect(clock.now().toISOString()).toBe("2026-12-17T12:00:00.000Z");

    const sys = systemClock();
    expect(sys.nowMs()).toBeGreaterThan(0);
    expect(sys.nowIso()).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("records notifications and supports noopNotifier", async () => {
    const recorder = createRecordingNotifier();
    await recorder.notify({
      type: "ready-for-review",
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      branch: "factory/issue-7",
      headSha: "a".repeat(40),
      runId: "run-1",
      timestamp: "2026-12-17T12:00:00.000Z",
    });
    expect(recorder.events).toHaveLength(1);
    const firstEvent = recorder.events[0];
    expect(firstEvent?.type).toBe("ready-for-review");

    if (firstEvent !== undefined) {
      await expect(noopNotifier.notify(firstEvent)).resolves.toBeUndefined();
    }
  });

  it("builds safe non-colliding recovery branch names that never target default branches", () => {
    const ref = buildRecoveryBranchName("factory/issue-7", "history-rewritten", "run-123");
    expect(ref).toBe("factory/recovery/factory-issue-7/history-rewritten-run-123");
    expect(ref).not.toBe("main");
  });
});
