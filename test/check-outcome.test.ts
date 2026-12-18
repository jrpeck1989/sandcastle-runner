import { describe, expect, it } from "vitest";
import { checkOutcome, type ProcessResult } from "../src/core/check-outcome.ts";

const run: ProcessResult = { lines: [], exitCode: 0, timedOut: false };

describe("checkOutcome", () => {
  it("passes only on a zero exit code with no tampered files", () => {
    expect(checkOutcome("npm run check", run)).toEqual({ status: "passed" });
  });

  it("reports a time-out even when the killed process left an exit code", () => {
    expect(checkOutcome("npm run check", { ...run, exitCode: 0, timedOut: true })).toEqual({ status: "timed-out" });
  });

  it("reports not-run when the process could not start", () => {
    expect(checkOutcome("npm run check", { ...run, exitCode: undefined, error: "spawn sh ENOENT" })).toEqual({
      status: "not-run",
      reason: "spawn sh ENOENT",
    });
  });

  it("names the command and exit code of a failure with the last 20 lines of output", () => {
    const lines = Array.from({ length: 25 }, (_, index) => `line ${String(index + 1)}`);
    const outcome = checkOutcome("sh check.sh", { lines, exitCode: 3, timedOut: false });
    expect(outcome).toEqual({
      status: "failed",
      detail: `\`sh check.sh\` exited with code 3:\n${lines.slice(5).join("\n")}`,
    });
  });

  it("reports a failure with no output and no exit code", () => {
    expect(checkOutcome("sh check.sh", { lines: [], exitCode: undefined, timedOut: false })).toEqual({
      status: "failed",
      detail: "`sh check.sh` exited with code unknown",
    });
  });

  it("returns a distinct tampered outcome when committed files were changed or deleted during the check", () => {
    expect(checkOutcome("sh check.sh", run, ["README.md", "tests/smoke.sh"])).toEqual({
      status: "tampered",
      changedFiles: ["README.md", "tests/smoke.sh"],
      exitCode: 0,
      detail:
        "files from the commit were changed or deleted in the check's copy while `sh check.sh` ran, so its result (exit code 0) does not describe the commit: README.md, tests/smoke.sh",
    });
  });

  it("lists at most ten tampered files in detail while preserving all paths on changedFiles", () => {
    const changed = Array.from({ length: 12 }, (_, index) => `f${String(index + 1)}.txt`);
    const outcome = checkOutcome("sh check.sh", run, changed);
    expect(outcome).toMatchObject({
      status: "tampered",
      changedFiles: changed,
      exitCode: 0,
      detail: expect.stringMatching(/f10\.txt and 2 more$/) as string,
    });
  });

  it("reports tampered ahead of command failure, while keeping timed-out and not-run precedence", () => {
    expect(checkOutcome("sh check.sh", { ...run, exitCode: 2 }, ["README.md"])).toMatchObject({
      status: "tampered",
      changedFiles: ["README.md"],
      exitCode: 2,
      detail: expect.stringContaining("(exit code 2) does not describe the commit: README.md") as string,
    });
    expect(checkOutcome("sh check.sh", { ...run, timedOut: true }, ["README.md"])).toEqual({ status: "timed-out" });
    expect(checkOutcome("sh check.sh", { ...run, exitCode: undefined, error: "spawn sh ENOENT" }, ["README.md"])).toEqual({
      status: "not-run",
      reason: "spawn sh ENOENT",
    });
  });
});
