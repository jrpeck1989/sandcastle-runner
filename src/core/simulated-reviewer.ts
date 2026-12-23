/**
 * Pure scripted reviewer and fixer agent generators for simulation mode.
 *
 * Produces deterministic POSIX shell scripts that verify role prompts and
 * container credential isolation, optionally exercise git/file mutations or
 * real fix commits in temporary clones, and emit realistic harness-specific
 * JSONL output across all four harnesses (`claude-code`, `codex`,
 * `antigravity`, `opencode`).
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import type { HarnessId, StructuredOutputMode } from "./harness-registry.ts";
import { COMPLETE_SIGNAL } from "./implement-outcome.ts";
import type { ReviewFinding } from "./review-verdict.ts";
import type { SandboxAgentSpec } from "./sandbox-runner.ts";
import { shellQuote, simulatedOutput, simulationReportSteps } from "./simulated-clients.ts";

export const REVIEWER_BEHAVIOURS = [
  "approve-first",
  "approve-after-fix-1",
  "approve-after-fix-2",
  "approve-after-fix-3",
  "exhaust-fixes",
  "malformed-then-approve",
  "malformed-exhausted",
  "mutate-branch",
  "missing-prior-finding",
] as const;
export type ReviewerBehaviour = (typeof REVIEWER_BEHAVIOURS)[number];

export const FIXER_BEHAVIOURS = ["fix-clean", "fix-failing-check", "fix-tampered-check"] as const;
export type FixerBehaviour = (typeof FIXER_BEHAVIOURS)[number];

export const PR_WRITER_BEHAVIOURS = [
  "valid-json",
  "valid-tags",
  "closing-keyword",
  "malformed",
  "wrong-shape",
  "mutate-branch",
] as const;
export type PrWriterBehaviour = (typeof PR_WRITER_BEHAVIOURS)[number];

export interface SimulatedReviewerOptions {
  readonly harness: HarnessId;
  readonly modelId: string;
  readonly behaviour: ReviewerBehaviour;
  /** 0-based invocation index of the reviewer within this ticket run. */
  readonly callIndex: number;
  readonly title: string;
  readonly structuredOutputMode: StructuredOutputMode;
  readonly env: Readonly<Record<string, string>>;
}

export interface SimulatedFixerOptions {
  readonly harness: HarnessId;
  readonly modelId: string;
  readonly behaviour: FixerBehaviour;
  /** 1-based fix cycle number. */
  readonly cycle: number;
  readonly title: string;
  readonly skillsCommit: string;
  readonly env: Readonly<Record<string, string>>;
}

const COMMIT =
  "git -c user.name='Simulated fixer' -c user.email='simulated@example.invalid' commit --quiet --no-verify -m";

const SIM_FINDING_1: ReviewFinding = {
  id: "F-1",
  axis: "correctness",
  severity: "blocking",
  file: "greeting.sh",
  line: 1,
  summary: "Greeting script should document its expected exit behaviour",
  evidence: "greeting.sh:1 lacks explicit safe shell mode (set -eu)",
  suggestedFix: "Add set -eu to greeting.sh",
};

const SIM_FINDING_2: ReviewFinding = {
  id: "F-2",
  axis: "tests",
  severity: "major",
  file: "tests/greeting.sh",
  line: 1,
  summary: "Greeting test should assert zero exit status explicitly",
  evidence: "tests/greeting.sh:1 checks output only",
  suggestedFix: "Keep set -eu in tests/greeting.sh",
};

const formatVerdictBody = (payload: unknown, mode: StructuredOutputMode): string =>
  mode === "tagged-json" ? `<verdict>${JSON.stringify(payload)}</verdict>` : JSON.stringify(payload);

const reviewPayloadFor = (
  behaviour: ReviewerBehaviour,
  callIndex: number,
  mode: StructuredOutputMode,
): { readonly text: string; readonly mutate: boolean } => {
  if (behaviour === "mutate-branch") {
    return {
      mutate: true,
      text: formatVerdictBody(
        { verdict: "approve", summary: "Edited file during review.", findings: [], priorFindings: [] },
        mode,
      ),
    };
  }

  if (behaviour === "approve-first") {
    return {
      mutate: false,
      text: formatVerdictBody(
        { verdict: "approve", summary: "All acceptance criteria satisfied and checks passed.", findings: [], priorFindings: [] },
        mode,
      ),
    };
  }

  if (behaviour === "missing-prior-finding") {
    if (callIndex === 0) {
      return {
        mutate: false,
        text: formatVerdictBody(
          { verdict: "request-changes", summary: "Two issues found.", findings: [SIM_FINDING_1, SIM_FINDING_2], priorFindings: [] },
          mode,
        ),
      };
    }
    return {
      mutate: false,
      text: formatVerdictBody(
        {
          verdict: "approve",
          summary: "Attempting to approve while dropping F-2.",
          findings: [],
          priorFindings: [{ id: "F-1", status: "fixed", evidence: "Added set -eu at greeting.sh:2" }],
        },
        mode,
      ),
    };
  }

  if (behaviour === "malformed-then-approve") {
    if (callIndex === 0) {
      return {
        mutate: false,
        text: formatVerdictBody(
          { verdict: "request-changes", summary: "Needs F-1 fix.", findings: [SIM_FINDING_1], priorFindings: [] },
          mode,
        ),
      };
    }
    if (callIndex === 1 || callIndex === 2) {
      return { mutate: false, text: "malformed reviewer output {{{ not json" };
    }
    return {
      mutate: false,
      text: formatVerdictBody(
        {
          verdict: "approve",
          summary: "F-1 verified fixed after malformed retries.",
          findings: [],
          priorFindings: [{ id: "F-1", status: "fixed", evidence: "Verified fix in greeting.sh:2" }],
        },
        mode,
      ),
    };
  }

  if (behaviour === "malformed-exhausted") {
    if (callIndex === 0) {
      return {
        mutate: false,
        text: formatVerdictBody(
          { verdict: "request-changes", summary: "Needs F-1 fix.", findings: [SIM_FINDING_1], priorFindings: [] },
          mode,
        ),
      };
    }
    return { mutate: false, text: "unparseable reviewer stream" };
  }

  // approve-after-fix-1, approve-after-fix-2, approve-after-fix-3, exhaust-fixes
  const approveAtCall =
    behaviour === "approve-after-fix-1"
      ? 1
      : behaviour === "approve-after-fix-2"
        ? 2
        : behaviour === "approve-after-fix-3"
          ? 3
          : Number.POSITIVE_INFINITY;

  if (callIndex === 0) {
    return {
      mutate: false,
      text: formatVerdictBody(
        { verdict: "request-changes", summary: "Found F-1.", findings: [SIM_FINDING_1], priorFindings: [] },
        mode,
      ),
    };
  }

  if (callIndex >= approveAtCall) {
    return {
      mutate: false,
      text: formatVerdictBody(
        {
          verdict: "approve",
          summary: `F-1 verified resolved on re-review ${String(callIndex)}.`,
          findings: [],
          priorFindings: [{ id: "F-1", status: "fixed", evidence: `Verified updated greeting.sh on cycle ${String(callIndex)}` }],
        },
        mode,
      ),
    };
  }

  return {
    mutate: false,
    text: formatVerdictBody(
      {
        verdict: "request-changes",
        summary: `F-1 still unresolved on re-review ${String(callIndex)}.`,
        findings: [],
        priorFindings: [{ id: "F-1", status: "still-open", evidence: `Issue still present in greeting.sh (cycle ${String(callIndex)})` }],
      },
      mode,
    ),
  };
};

const printLines = (lines: readonly string[]): string[] =>
  lines.map((line) => `printf '%s\\n' ${shellQuote(line)}`);

/** Builds the deterministic POSIX shell script for a scripted simulation reviewer. */
export const simulatedReviewerScript = (options: SimulatedReviewerOptions): string => {
  const { harness, modelId, behaviour, callIndex, title, structuredOutputMode } = options;
  const requiredFragment = `<ticket-title>${title}</ticket-title>`;
  const promptCheck = `case "$prompt" in *${shellQuote(requiredFragment)}*) ;; *) echo ${shellQuote(`simulated reviewer: prompt missing ticket title`)}; exit 2 ;; esac`;

  const decision = reviewPayloadFor(behaviour, callIndex, structuredOutputMode);
  const output = simulatedOutput(harness, "ok", modelId, decision.text);

  return [
    ...simulationReportSteps(harness, "review"),
    promptCheck,
    ...(decision.mutate ? ["echo '# rogue reviewer edit' >> greeting.sh"] : []),
    ...printLines(output.lines),
    `exit ${String(output.exitCode)}`,
  ].join("\n");
};

/** Pure `SandboxAgentSpec` (command variant) for running a simulated reviewer. */
export const simulatedReviewerCommand = (
  options: SimulatedReviewerOptions,
): Extract<SandboxAgentSpec, { readonly kind: "command" }> => ({
  kind: "command",
  name: `simulated-reviewer-${options.harness}`,
  command: simulatedReviewerScript(options),
  env: { ...options.env },
});

/** Builds the deterministic POSIX shell script for a scripted simulation fixer. */
export const simulatedFixerScript = (options: SimulatedFixerOptions): string => {
  const { harness, modelId, behaviour, cycle, title, skillsCommit } = options;
  const requiredFragments = [`<ticket-title>${title}</ticket-title>`, skillsCommit];
  const promptChecks = requiredFragments.map(
    (fragment) =>
      `case "$prompt" in *${shellQuote(fragment)}*) ;; *) echo ${shellQuote(`simulated fixer: prompt missing required text: ${fragment}`)}; exit 2 ;; esac`,
  );

  let work: string[];
  if (behaviour === "fix-failing-check") {
    work = [
      `printf '%s\\n' '#!/bin/sh' 'echo broken' > greeting.sh`,
      "git add greeting.sh",
      `${COMMIT} ${shellQuote(`Broken fix cycle ${String(cycle)}`)}`,
    ];
  } else if (behaviour === "fix-tampered-check") {
    work = [
      `printf '%s\\n' '#!/bin/sh' 'echo tampered >> README.md' 'exit 0' > tests/tamper.sh`,
      "git add tests/tamper.sh",
      `${COMMIT} ${shellQuote(`Tampering fix cycle ${String(cycle)}`)}`,
    ];
  } else {
    work = [
      `printf '%s\\n' '#!/bin/sh' 'set -eu' '# fix cycle ${String(cycle)}' 'echo hello' > greeting.sh`,
      "git add greeting.sh",
      `${COMMIT} ${shellQuote(`Fix review findings (cycle ${String(cycle)})`)}`,
    ];
  }

  const answer = [
    `F-1 — fixed — added set -eu in greeting.sh (cycle ${String(cycle)})`,
    `F-2 — fixed — verified tests/greeting.sh passes cleanly (cycle ${String(cycle)})`,
    COMPLETE_SIGNAL,
  ].join("\n");

  const output = simulatedOutput(harness, "ok", modelId, answer);

  return [
    ...simulationReportSteps(harness, "fix"),
    ...promptChecks,
    ...work,
    ...printLines(output.lines),
    `exit ${String(output.exitCode)}`,
  ].join("\n");
};

/** Pure `SandboxAgentSpec` (command variant) for running a simulated fixer. */
export const simulatedFixerCommand = (
  options: SimulatedFixerOptions,
): Extract<SandboxAgentSpec, { readonly kind: "command" }> => ({
  kind: "command",
  name: `simulated-fixer-${options.harness}`,
  command: simulatedFixerScript(options),
  env: { ...options.env },
});

export interface SimulatedPrWriterOptions {
  readonly harness: HarnessId;
  readonly modelId: string;
  readonly behaviour: PrWriterBehaviour;
  readonly displayId: string;
  readonly branch: string;
  readonly title: string;
  readonly structuredOutputMode: StructuredOutputMode;
  readonly env: Readonly<Record<string, string>>;
}

const makeSimulatedMakeAPrBody = (displayId: string, branch: string, extraClosingKeyword = false): string =>
  [
    "## Why",
    "",
    extraClosingKeyword
      ? `The repository lacked the requested command. Fixes ${displayId}.`
      : `The repository lacked the requested command described in ${displayId}. Ref: ${displayId}.`,
    "",
    "## What shipped",
    "",
    "- Users can run the new greeting command from the shell and receive the expected output.",
    "- Automated checks verify the command output end-to-end.",
    "",
    "## Checks",
    "",
    "- Not checked: live remote provider integration (simulated run).",
    "",
    "## Test it yourself",
    "",
    `About 2 minutes. Start with \`git fetch origin && git checkout ${branch}\`.`,
    "",
    "### Command line",
    "",
    "1. `sh greeting.sh` (Not run by the author — PR writer is read-only.)",
    "   Expect: prints `hello` and exits 0.",
    "",
    "## Decisions needed",
    "",
    "None. This can merge once reviewed.",
    "",
    "## Risk",
    "",
    "**Door:** two-way. **Blast radius:** isolated to the new greeting command and its test script.",
  ].join("\n");

/** Pure `SandboxAgentSpec` (command variant) for running a simulated `pr-writer`. */
export const simulatedPrWriterCommand = (
  options: SimulatedPrWriterOptions,
): Extract<SandboxAgentSpec, { readonly kind: "command" }> => {
  const { harness, modelId, behaviour, displayId, branch, title, structuredOutputMode } = options;
  let text: string;
  let mutate = false;
  if (behaviour === "malformed") {
    text = "unparseable pr-writer output without json or tags";
  } else if (behaviour === "wrong-shape") {
    text =
      structuredOutputMode === "tagged-json"
        ? `<pr-title>${title} (${displayId})</pr-title>\n<pr-body>## Summary\n\nMissing required make-a-pr sections.</pr-body>`
        : JSON.stringify({ title: `${title} (${displayId})`, body: "## Summary\n\nMissing required make-a-pr sections." });
  } else if (behaviour === "mutate-branch") {
    mutate = true;
    text = JSON.stringify({ title: `${title} (${displayId})`, body: makeSimulatedMakeAPrBody(displayId, branch) });
  } else if (behaviour === "closing-keyword") {
    const body = makeSimulatedMakeAPrBody(displayId, branch, true);
    text =
      structuredOutputMode === "tagged-json"
        ? `<pr-title>Closes ${displayId}: ${title}</pr-title>\n<pr-body>${body}</pr-body>`
        : JSON.stringify({ title: `Closes ${displayId}: ${title}`, body });
  } else if (behaviour === "valid-tags" || structuredOutputMode === "tagged-json") {
    const body = makeSimulatedMakeAPrBody(displayId, branch);
    text = `<pr-title>${title} (${displayId})</pr-title>\n<pr-body>${body}</pr-body>`;
  } else {
    text = JSON.stringify({
      title: `${title} (${displayId})`,
      body: makeSimulatedMakeAPrBody(displayId, branch),
    });
  }

  const promptChecks = ["## Why", "<diff>"].map(
    (fragment) =>
      `case "$prompt" in *${shellQuote(fragment)}*) ;; *) echo ${shellQuote(`simulated pr-writer: prompt missing required text: ${fragment}`)}; exit 2 ;; esac`,
  );

  const output = simulatedOutput(harness, "ok", modelId, text);
  const command = [
    ...simulationReportSteps(harness, "pr-writer"),
    ...promptChecks,
    ...(mutate ? ["echo '# rogue pr-writer edit' >> greeting.sh"] : []),
    ...printLines(output.lines),
    `exit ${String(output.exitCode)}`,
  ].join("\n");

  return {
    kind: "command",
    name: `simulated-pr-writer-${harness}`,
    command,
    env: { ...options.env },
  };
};
