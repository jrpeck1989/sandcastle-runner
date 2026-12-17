import { describe, expect, it } from "vitest";
import type { CheckOutcome } from "../src/core/check-outcome.ts";
import type { HarnessRunResult } from "../src/core/harness-runner.ts";
import {
  BLOCKED_PROMISE_SIGNAL,
  COMPLETE_SIGNAL,
  blockedSignal,
  classifyImplementation,
  readAgentReport,
  readAgentReportFromHarnessResult,
  type AgentReport,
} from "../src/core/implement-outcome.ts";
import { simulatedOutput } from "../src/core/simulated-clients.ts";

const cleanBranch = {
  differsFromBase: true,
  uncommitted: [] as readonly string[],
  branchStatus: "ok" as const,
};

const passedCheck: CheckOutcome = { status: "passed" };

describe("readAgentReport", () => {
  it("reads only the final answer across all four harnesses and ignores echoed tool output", () => {
    const claudeLines = [
      JSON.stringify({ type: "assistant", message: { content: `Reading file containing ${blockedSignal("not a real block")}` } }),
      ...simulatedOutput("claude-code", "ok", "claude-opus-5-5", `All criteria met.\n${COMPLETE_SIGNAL}`).lines,
    ];
    expect(readAgentReport("claude-code", { lines: claudeLines, exitCode: 0, timedOut: false })).toEqual({
      kind: "answer",
      completed: true,
      blocked: null,
    });

    const codexLines = simulatedOutput("codex", "ok", "gpt-6.2-sol", `Done.\n${COMPLETE_SIGNAL}`).lines;
    expect(readAgentReport("codex", { lines: codexLines, exitCode: 0, timedOut: false })).toEqual({
      kind: "answer",
      completed: true,
      blocked: null,
    });

    const agyLines = simulatedOutput(
      "antigravity",
      "ok",
      "gemini-4-neon",
      `Stopping.\n${blockedSignal("Need schema confirmation")}`,
    ).lines;
    expect(readAgentReport("antigravity", { lines: agyLines, exitCode: 0, timedOut: false })).toEqual({
      kind: "answer",
      completed: false,
      blocked: "Need schema confirmation",
    });

    const opencodeLines = simulatedOutput(
      "opencode",
      "ok",
      "openrouter/deepseek/deepseek-v4.1-flash-1017",
      `Stopping.\n${BLOCKED_PROMISE_SIGNAL}`,
    ).lines;
    expect(readAgentReport("opencode", { lines: opencodeLines, exitCode: 0, timedOut: false })).toEqual({
      kind: "answer",
      completed: false,
      blocked: "the agent signalled BLOCKED",
    });
  });

  it("classifies sandbox failure, timeout, budget errors, ordinary errors, and missing results", () => {
    expect(
      readAgentReport("claude-code", { lines: [], exitCode: undefined, timedOut: false, sandboxFailed: true, error: "docker crashed" }),
    ).toEqual({ kind: "sandbox-failure", detail: "docker crashed" });

    expect(readAgentReport("claude-code", { lines: [], exitCode: undefined, timedOut: true })).toEqual({ kind: "timeout" });

    expect(
      readAgentReport("claude-code", {
        lines: [JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true })],
        exitCode: 1,
        timedOut: false,
      }),
    ).toEqual({ kind: "error", detail: "error_max_turns", budget: true });

    expect(
      readAgentReport("codex", {
        lines: [JSON.stringify({ type: "turn.failed", error: { message: "rate limited" } })],
        exitCode: 1,
        timedOut: false,
      }),
    ).toEqual({ kind: "error", detail: "rate limited", budget: false });

    expect(readAgentReport("claude-code", { lines: ["not-json"], exitCode: 2, timedOut: false })).toEqual({
      kind: "no-result",
      detail: "no claude-code result could be read from the output (exit code 2)",
    });
  });

  it("adapts a normalised HarnessRunResult into an AgentReport", () => {
    const okResult: HarnessRunResult = {
      ok: true,
      harness: "claude-code",
      output: `Done\n${COMPLETE_SIGNAL}\n${blockedSignal("Ambiguous edge case")}`,
      evidence: { answeredBy: ["claude-opus-5-5"], usageFor: ["claude-opus-5-5"] },
      limitReport: {
        timeoutMs: 60_000,
        timeoutEnforcement: "orchestrator-abort",
        maxTurns: 50,
        maxTurnsEnforcement: "client-flag",
        maxBudgetUsd: 5,
        maxBudgetUsdEnforcement: "client-flag",
      },
    };
    expect(readAgentReportFromHarnessResult(okResult)).toEqual({
      kind: "answer",
      completed: true,
      blocked: "Ambiguous edge case",
    });

    const timeoutResult: HarnessRunResult = {
      ok: false,
      harness: "codex",
      errorCode: "timeout",
      detail: "wall-clock timeout exceeded",
      evidence: { answeredBy: [], usageFor: [] },
      limitReport: okResult.limitReport,
    };
    expect(readAgentReportFromHarnessResult(timeoutResult)).toEqual({ kind: "timeout" });
  });
});

describe("classifyImplementation", () => {
  it("returns ready-for-review only when completed, non-empty diff, clean branch, and checks passed", () => {
    const agent: AgentReport = { kind: "answer", completed: true, blocked: null };
    expect(classifyImplementation({ agent, branch: cleanBranch, check: passedCheck })).toEqual({
      outcome: "ready-for-review",
    });
  });

  it("gives strict precedence to blocked signals over completion signals", () => {
    const agent: AgentReport = { kind: "answer", completed: true, blocked: "Unclear migration rollback policy" };
    const verdict = classifyImplementation({ agent, branch: cleanBranch, check: passedCheck });
    expect(verdict.outcome).toBe("blocked");
    if (verdict.outcome === "blocked") {
      expect(verdict.reasons.map((r) => r.code)).toEqual(["agent-blocked"]);
      expect(verdict.reasons[0]?.detail).toContain("Unclear migration rollback policy");
    }
  });

  it("rejects empty diffs when the agent claims completion", () => {
    const agent: AgentReport = { kind: "answer", completed: true, blocked: null };
    const verdict = classifyImplementation({
      agent,
      branch: { ...cleanBranch, differsFromBase: false },
      check: passedCheck,
    });
    expect(verdict.outcome).toBe("blocked");
    if (verdict.outcome === "blocked") {
      expect(verdict.reasons.map((r) => r.code)).toEqual(["no-changes"]);
    }
  });

  it("gives tampered checks a distinct checks-tampered block code", () => {
    const agent: AgentReport = { kind: "answer", completed: true, blocked: null };
    const tampered: CheckOutcome = {
      status: "tampered",
      changedFiles: ["src/app.ts"],
      exitCode: 0,
      detail: "files from the commit were changed during check: src/app.ts",
    };
    const verdict = classifyImplementation({ agent, branch: cleanBranch, check: tampered });
    expect(verdict.outcome).toBe("blocked");
    if (verdict.outcome === "blocked") {
      expect(verdict.reasons.map((r) => r.code)).toEqual(["checks-tampered"]);
      expect(verdict.reasons[0]?.detail).toContain("src/app.ts");
    }
  });

  it("reports failed, timed-out, and not-run checks, uncommitted files, and rewritten/renamed branches", () => {
    const agent: AgentReport = { kind: "answer", completed: true, blocked: null };

    const failedCheckVerdict = classifyImplementation({
      agent,
      branch: { ...cleanBranch, uncommitted: ["scratch.txt"] },
      check: { status: "failed", detail: "npm run check exited with code 1" },
    });
    expect(failedCheckVerdict.outcome).toBe("blocked");
    if (failedCheckVerdict.outcome === "blocked") {
      expect(failedCheckVerdict.reasons.map((r) => r.code)).toEqual(["uncommitted-changes", "checks-failed"]);
    }

    const rewrittenVerdict = classifyImplementation({
      agent,
      branch: {
        differsFromBase: true,
        uncommitted: [],
        branchStatus: "history-rewritten",
        quarantineRef: "refs/factory/quarantine/factory/issue-7/history-rewritten-abc1234",
      },
      check: passedCheck,
    });
    expect(rewrittenVerdict.outcome).toBe("blocked");
    if (rewrittenVerdict.outcome === "blocked") {
      expect(rewrittenVerdict.reasons.map((r) => r.code)).toEqual(["history-rewritten"]);
      expect(rewrittenVerdict.reasons[0]?.detail).toContain("refs/factory/quarantine/");
    }

    const renamedVerdict = classifyImplementation({
      agent,
      branch: {
        differsFromBase: true,
        uncommitted: [],
        branchStatus: "branch-renamed",
        renamedTo: "oops-branch",
        quarantineRef: "refs/factory/quarantine/factory/issue-7/branch-renamed-def5678",
      },
      check: passedCheck,
    });
    expect(renamedVerdict.outcome).toBe("blocked");
    if (renamedVerdict.outcome === "blocked") {
      expect(renamedVerdict.reasons.map((r) => r.code)).toEqual(["branch-renamed"]);
      expect(renamedVerdict.reasons[0]?.detail).toContain("oops-branch");
      expect(renamedVerdict.reasons[0]?.detail).toContain("refs/factory/quarantine/");
    }
  });
});
