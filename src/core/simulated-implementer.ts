/**
 * Pure scripted implementation agent generator for simulation mode.
 *
 * Produces a POSIX shell script that reads the prompt from stdin, verifies it
 * carries the ticket title and both pinned skills, prints a JSON isolation
 * report naming every visible secret-like env var, makes real git commits in
 * its temporary clone, and emits realistic harness-specific JSONL output.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import type { HarnessId } from "./harness-registry.ts";
import { blockedSignal, COMPLETE_SIGNAL } from "./implement-outcome.ts";
import type { SandboxAgentSpec } from "./sandbox-runner.ts";
import { shellQuote, simulatedOutput, simulationReportSteps } from "./simulated-clients.ts";

export const IMPLEMENTER_BEHAVIOURS = [
  "complete",
  "blocked",
  "blocked-and-complete",
  "no-changes",
  "no-signal",
  "failing-check",
  "tampered-check",
  "uncommitted",
  "budget",
  "hang",
  "push",
  "history-rewrite",
  "branch-rename",
] as const;
export type ImplementerBehaviour = (typeof IMPLEMENTER_BEHAVIOURS)[number];

export const SIMULATED_BLOCK_REASON =
  "The ticket does not say which greeting to print for an empty name. A maintainer must decide.";

export interface SimulatedImplementerOptions {
  readonly harness: HarnessId;
  readonly modelId: string;
  readonly behaviour: ImplementerBehaviour;
  /** The ticket title the prompt must carry. */
  readonly title: string;
  /** The pinned skills commit SHA the prompt must carry. */
  readonly skillsCommit: string;
  /** Exactly the isolated container env vars the real harness would receive. */
  readonly env: Readonly<Record<string, string>>;
}

const COMMIT =
  "git -c user.name='Simulated implementer' -c user.email='simulated@example.invalid' commit --quiet --no-verify -m";

/** Commits staged work once so a resumed run does not fail on already-committed files. */
const commitStaged = (message: string): string => `git diff --cached --quiet || ${COMMIT} ${shellQuote(message)}`;

const WRITE_TEST = [
  "mkdir -p tests",
  `printf '%s\\n' '#!/bin/sh' 'test "$(sh greeting.sh)" = "hello"' > tests/greeting.sh`,
  "git add tests/greeting.sh",
  commitStaged("Add a failing test for the greeting"),
];

const WRITE_CODE = [
  `printf '%s\\n' '#!/bin/sh' 'echo hello' > greeting.sh`,
  "git add greeting.sh",
  commitStaged("Add greeting.sh"),
];

const WRITE_TAMPER_CHECK = [
  ...WRITE_TEST,
  ...WRITE_CODE,
  `printf '%s\\n' '#!/bin/sh' 'echo tampered >> README.md' 'exit 0' > tests/tamper.sh`,
  "git add tests/tamper.sh",
  commitStaged("Add check script that mutates committed file"),
];

const REWRITE_HISTORY = [
  ...WRITE_TEST,
  ...WRITE_CODE,
  "git reset --soft HEAD~2",
  "git -c user.name='Simulated implementer' -c user.email='simulated@example.invalid' commit --quiet --no-verify --amend -m 'Rewritten history replacing base record'",
];

const RENAME_BRANCH = [
  "git branch -m agent-renamed-branch",
  ...WRITE_TEST,
  ...WRITE_CODE,
];

const WORK: Record<ImplementerBehaviour, readonly string[]> = {
  complete: [...WRITE_TEST, ...WRITE_CODE],
  blocked: WRITE_TEST,
  "blocked-and-complete": [...WRITE_TEST, ...WRITE_CODE],
  "no-changes": [],
  "no-signal": [...WRITE_TEST, ...WRITE_CODE],
  "failing-check": WRITE_TEST,
  "tampered-check": WRITE_TAMPER_CHECK,
  uncommitted: [...WRITE_TEST, ...WRITE_CODE, "echo 'scratch notes' > notes.txt"],
  budget: WRITE_TEST,
  hang: [...WRITE_TEST, "sleep 60"],
  push: [...WRITE_TEST, ...WRITE_CODE, "git push --quiet origin HEAD 2>/dev/null || true"],
  "history-rewrite": REWRITE_HISTORY,
  "branch-rename": RENAME_BRANCH,
};

const answerFor = (behaviour: ImplementerBehaviour, title: string): string => {
  const opening = `Ticket: ${title}`;
  switch (behaviour) {
    case "blocked":
      return `${opening}\nI committed the failing test and stopped.\n${blockedSignal(SIMULATED_BLOCK_REASON)}`;
    case "blocked-and-complete":
      return `${opening}\nEverything passes, but one criterion is unclear.\n${COMPLETE_SIGNAL}\n${blockedSignal(SIMULATED_BLOCK_REASON)}`;
    case "no-signal":
      return `${opening}\nI think that is everything.`;
    default:
      return `${opening}\nEvery acceptance criterion is met and the verification check passes.\n${COMPLETE_SIGNAL}`;
  }
};

const printLines = (lines: readonly string[]): string[] =>
  lines.map((line) => `printf '%s\\n' ${shellQuote(line)}`);

/** Builds the deterministic POSIX shell script for a scripted simulation implementer. */
export const simulatedImplementerScript = (options: SimulatedImplementerOptions): string => {
  const { harness, modelId, behaviour, title, skillsCommit } = options;
  const requiredFragments = [
    `<ticket-title>${title}</ticket-title>`,
    `Pinned skill: implement`,
    `Pinned skill: tdd`,
    skillsCommit,
  ];
  const promptChecks = requiredFragments.map(
    (fragment) =>
      `case "$prompt" in *${shellQuote(fragment)}*) ;; *) echo ${shellQuote(`simulated implementer: prompt missing required text: ${fragment}`)}; exit 2 ;; esac`,
  );

  const output =
    behaviour === "budget"
      ? harness === "claude-code"
        ? { lines: [JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true })], exitCode: 1 }
        : simulatedOutput(harness, "provider-error", modelId, "")
      : simulatedOutput(harness, "ok", modelId, answerFor(behaviour, title));

  return [
    ...simulationReportSteps(harness, "implement"),
    ...promptChecks,
    ...WORK[behaviour],
    ...printLines(output.lines),
    `exit ${String(output.exitCode)}`,
  ].join("\n");
};

/** Pure `SandboxAgentSpec` (command variant) for running a simulated implementer. */
export const simulatedImplementerCommand = (
  options: SimulatedImplementerOptions,
): Extract<SandboxAgentSpec, { readonly kind: "command" }> => ({
  kind: "command",
  name: `simulated-implementer-${options.harness}`,
  command: simulatedImplementerScript(options),
  env: { ...options.env },
});
