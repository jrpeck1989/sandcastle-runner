/**
 * Built-in end-to-end delivery simulation scenarios, deterministic evaluator,
 * and redacted Markdown summary renderer.
 *
 * Every scenario runs scripted harnesses against real temporary git repos and
 * in-memory tracker doubles with zero secrets and zero model spend.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import type { BlockedResult, RefusalStage, RunTicketResult } from "./delivery-engine.ts";
import { describeCheck, describePublished, renderReasons, renderRemainingFindings } from "./implement-handover.ts";
import type { BlockCode } from "./implement-outcome.ts";
import { factoryBranch } from "./issue-branch.ts";
import {
  resolveLabelVocabulary,
  stageLabelsOf,
  type LabelVocabulary,
  type TrackedTicket,
} from "./issue-tracker.ts";
import type { ScenarioEvaluation } from "./preflight-scenarios.ts";
import { shortSha } from "./primitives.ts";
import { fenceSafe } from "./redaction.ts";
import { readSimulationReport } from "./simulated-clients.ts";
import type { ImplementerBehaviour } from "./simulated-implementer.ts";
import type { FixerBehaviour, ReviewerBehaviour } from "./simulated-reviewer.ts";

export const IMPLEMENT_SCENARIOS = [
  "success",
  "review-fix-approve",
  "review-exhausted",
  "review-malformed-retry",
  "reviewer-mutated",
  "blocked",
  "blocked-precedence",
  "empty-diff",
  "failed-check",
  "tampered-check",
  "resume",
  "base-drift",
  "checkpoint-resume",
  "unverified-model-id",
] as const;
export type ImplementScenario = (typeof IMPLEMENT_SCENARIOS)[number];

export interface ScenarioStep {
  readonly label: string;
  /** Operator or environment action performed before this step runs. */
  readonly before?: "hand-back" | "move-base-and-hand-back";
  readonly behaviour: ImplementerBehaviour;
  readonly reviewerBehaviour?: ReviewerBehaviour;
  readonly fixerBehaviour?: FixerBehaviour;
  /** Marks the implementer model unverified for this step. */
  readonly unverifiedImplementModel?: boolean;
  /** Simulates a crash during verification after the implemented checkpoint is saved. */
  readonly crashDuringVerify?: boolean;
}

export type ExpectedOutcome =
  | {
      readonly outcome: "approved";
      readonly resumed: boolean;
      readonly resumedFromCheckpoint?: boolean;
      readonly fixCyclesRun?: number;
    }
  | { readonly outcome: "ready-for-review"; readonly resumed: boolean; readonly resumedFromCheckpoint?: boolean }
  | { readonly outcome: "blocked"; readonly reasons: readonly BlockCode[] }
  | { readonly outcome: "refused"; readonly stage: RefusalStage };

export interface ImplementScenarioPlan {
  readonly description: string;
  readonly steps: readonly ScenarioStep[];
  readonly expected: ExpectedOutcome;
  /** Expected stage label afterwards, or null for none. */
  readonly stageLabel: string | null;
  /** Expected number of commits on the remote issue branch ahead of initial base, or null if branch must not exist. */
  readonly remoteCommits: number | null;
  /** Optional expected number of implementer runs in the final step (e.g. 0 on checkpoint resume). */
  readonly expectedLastStepAgentRuns?: number;
}

const DEFAULT_LABELS = resolveLabelVocabulary();

const PLANS: Readonly<Record<ImplementScenario, ImplementScenarioPlan>> = {
  success: {
    description:
      "The agent implements the feature, passes checks, and the independent reviewer approves immediately on round 1.",
    steps: [{ label: "Run", behaviour: "complete", reviewerBehaviour: "approve-first" }],
    expected: { outcome: "approved", resumed: false, fixCyclesRun: 0 },
    stageLabel: DEFAULT_LABELS.reviewing,
    remoteCommits: 3,
  },
  "review-fix-approve": {
    description:
      "Round 1 review raises finding F-1; fix cycle 1 resolves it and passes checks; re-review approves with full finding accounting.",
    steps: [{ label: "Run", behaviour: "complete", reviewerBehaviour: "approve-after-fix-1", fixerBehaviour: "fix-clean" }],
    expected: { outcome: "approved", resumed: false, fixCyclesRun: 1 },
    stageLabel: DEFAULT_LABELS.reviewing,
    remoteCommits: 4,
  },
  "review-exhausted": {
    description:
      "Review stays unapproved across all 3 bounded fix cycles; fix 3 is verified and re-reviewed (no 4th fix) before parking as blocked.",
    steps: [{ label: "Run", behaviour: "complete", reviewerBehaviour: "exhaust-fixes", fixerBehaviour: "fix-clean" }],
    expected: { outcome: "blocked", reasons: ["review-exhausted"] },
    stageLabel: DEFAULT_LABELS.blocked,
    remoteCommits: 6,
  },
  "review-malformed-retry": {
    description:
      "Re-review produces malformed output twice (2 independent retries without consuming fix budget) and approves on attempt 3.",
    steps: [{ label: "Run", behaviour: "complete", reviewerBehaviour: "malformed-then-approve", fixerBehaviour: "fix-clean" }],
    expected: { outcome: "approved", resumed: false, fixCyclesRun: 1 },
    stageLabel: DEFAULT_LABELS.reviewing,
    remoteCommits: 4,
  },
  "reviewer-mutated": {
    description:
      "Independent reviewer attempts to mutate a file in its read-only checkout; the engine rejects it fail-closed.",
    steps: [{ label: "Run", behaviour: "complete", reviewerBehaviour: "mutate-branch" }],
    expected: { outcome: "blocked", reasons: ["reviewer-mutated-branch"] },
    stageLabel: DEFAULT_LABELS.blocked,
    remoteCommits: 3,
  },
  blocked: {
    description: "The agent commits a failing test and signals that the ticket is ambiguous.",
    steps: [{ label: "Run", behaviour: "blocked" }],
    expected: { outcome: "blocked", reasons: ["agent-blocked", "checks-failed"] },
    stageLabel: DEFAULT_LABELS.blocked,
    remoteCommits: 2,
  },
  "blocked-precedence": {
    description: "The agent writes passing code and emits BOTH COMPLETE and BLOCKED signals; BLOCKED strictly wins.",
    steps: [{ label: "Run", behaviour: "blocked-and-complete" }],
    expected: { outcome: "blocked", reasons: ["agent-blocked"] },
    stageLabel: DEFAULT_LABELS.blocked,
    remoteCommits: 3,
  },
  "empty-diff": {
    description: "The agent signals completion without modifying any files; the engine rejects the empty diff.",
    steps: [{ label: "Run", behaviour: "no-changes" }],
    expected: { outcome: "blocked", reasons: ["no-changes"] },
    stageLabel: DEFAULT_LABELS.blocked,
    remoteCommits: 1,
  },
  "failed-check": {
    description: "The agent signals completion, but the verification check fails on the clean checkout copy.",
    steps: [{ label: "Run", behaviour: "failing-check" }],
    expected: { outcome: "blocked", reasons: ["checks-failed"] },
    stageLabel: DEFAULT_LABELS.blocked,
    remoteCommits: 2,
  },
  "tampered-check": {
    description: "The verification check mutates a committed file while exiting 0; the engine flags a distinct checks-tampered block.",
    steps: [{ label: "Run", behaviour: "tampered-check" }],
    expected: { outcome: "blocked", reasons: ["checks-tampered"] },
    stageLabel: DEFAULT_LABELS.blocked,
    remoteCommits: 4,
  },
  resume: {
    description: "Run 1 blocks; a maintainer removes factory:blocked; Run 2 resumes the same branch, passes review, and is approved.",
    steps: [
      { label: "First run", behaviour: "blocked" },
      { label: "Second run after hand-back", before: "hand-back", behaviour: "complete", reviewerBehaviour: "approve-first" },
    ],
    expected: { outcome: "approved", resumed: true, fixCyclesRun: 0 },
    stageLabel: DEFAULT_LABELS.reviewing,
    remoteCommits: 3,
  },
  "base-drift": {
    description: "Run 1 blocks; main gains a commit before hand-back; Run 2 blocks with base-drift without touching the branch.",
    steps: [
      { label: "First run", behaviour: "blocked" },
      { label: "Second run after base moved", before: "move-base-and-hand-back", behaviour: "complete" },
    ],
    expected: { outcome: "blocked", reasons: ["base-drift"] },
    stageLabel: DEFAULT_LABELS.blocked,
    remoteCommits: 2,
  },
  "checkpoint-resume": {
    description:
      "Run 1 crashes during verification after saving the implemented checkpoint; Run 2 resumes from checkpoint without re-running the implementer, verifies, and passes independent review.",
    steps: [
      { label: "First run (crashes during verify)", behaviour: "complete", crashDuringVerify: true },
      { label: "Second run (resumes from checkpoint)", before: "hand-back", behaviour: "complete", reviewerBehaviour: "approve-first" },
    ],
    expected: { outcome: "approved", resumed: true, resumedFromCheckpoint: true, fixCyclesRun: 0 },
    stageLabel: DEFAULT_LABELS.reviewing,
    remoteCommits: 3,
    expectedLastStepAgentRuns: 0,
  },
  "unverified-model-id": {
    description: "The implementer model is marked unverified, so preflight refuses before claiming with zero model calls.",
    steps: [{ label: "Run", behaviour: "complete", unverifiedImplementModel: true }],
    expected: { outcome: "refused", stage: "preflight" },
    stageLabel: null,
    remoteCommits: null,
  },
};

export const parseImplementScenario = (input: string | undefined): ImplementScenario => {
  const value = (input ?? "").trim();
  if (value === "") return "success";
  if ((IMPLEMENT_SCENARIOS as readonly string[]).includes(value)) {
    return value as ImplementScenario;
  }
  throw new Error(`Unknown simulation scenario "${value}". Use one of: ${IMPLEMENT_SCENARIOS.join(", ")}.`);
};

export const implementScenarioPlan = (name: ImplementScenario): ImplementScenarioPlan => PLANS[name];

export interface ScenarioObservation {
  readonly labels: readonly string[];
  /** Commit subjects on the remote issue branch ahead of initial base, newest first, or null if absent. */
  readonly remoteCommits: readonly string[] | null;
  readonly remoteTip: string | null;
  readonly handovers: number;
  /** Secret-like env var names visible to the implementer in its last run, or null if no agent ran. */
  readonly agentSecretNames: readonly string[] | null;
  /** How many times the implementer agent executed in the final step. */
  readonly lastStepAgentRuns: number;
}

export const evaluateImplementScenario = (
  name: ImplementScenario,
  result: RunTicketResult,
  observed: ScenarioObservation,
  labels: LabelVocabulary = DEFAULT_LABELS,
): ScenarioEvaluation => {
  const plan = PLANS[name];
  const { expected } = plan;
  const mismatches: string[] = [];

  if (result.outcome !== expected.outcome) {
    mismatches.push(`Expected the last run to be "${expected.outcome}" but it was "${result.outcome}".`);
  } else if (result.outcome === "approved" && expected.outcome === "approved") {
    if (result.resumed !== expected.resumed) {
      mismatches.push(`Expected resumed to be ${String(expected.resumed)} but got ${String(result.resumed)}.`);
    }
    if (
      expected.resumedFromCheckpoint !== undefined &&
      result.resumedFromCheckpoint !== expected.resumedFromCheckpoint
    ) {
      mismatches.push(
        `Expected resumedFromCheckpoint to be ${String(expected.resumedFromCheckpoint)} but got ${String(result.resumedFromCheckpoint)}.`,
      );
    }
    if (expected.fixCyclesRun !== undefined && result.fixCyclesRun !== expected.fixCyclesRun) {
      mismatches.push(
        `Expected fixCyclesRun to be ${String(expected.fixCyclesRun)} but got ${String(result.fixCyclesRun)}.`,
      );
    }
    if (observed.remoteTip !== result.head) {
      mismatches.push("Expected the remote branch to point at the approved commit.");
    }
  } else if (result.outcome === "ready-for-review" && expected.outcome === "ready-for-review") {
    if (result.resumed !== expected.resumed) {
      mismatches.push(`Expected resumed to be ${String(expected.resumed)} but got ${String(result.resumed)}.`);
    }
    if (
      expected.resumedFromCheckpoint !== undefined &&
      result.resumedFromCheckpoint !== expected.resumedFromCheckpoint
    ) {
      mismatches.push(
        `Expected resumedFromCheckpoint to be ${String(expected.resumedFromCheckpoint)} but got ${String(result.resumedFromCheckpoint)}.`,
      );
    }
    if (observed.remoteTip !== result.head) {
      mismatches.push("Expected the remote branch to point at the verified commit.");
    }
  } else if (result.outcome === "blocked" && expected.outcome === "blocked") {
    const codes = result.reasons.map((reason) => reason.code);
    if (codes.join(",") !== expected.reasons.join(",")) {
      mismatches.push(`Expected reasons [${expected.reasons.join(", ")}] but got [${codes.join(", ")}].`);
    }
    if (observed.remoteTip !== result.head) {
      mismatches.push("Expected the remote branch to hold the blocked run's preserved commits.");
    }
    if (observed.handovers < 1) {
      mismatches.push("Expected a handover comment on the ticket.");
    }
  } else if (result.outcome === "refused" && expected.outcome === "refused") {
    if (result.stage !== expected.stage) {
      mismatches.push(`Expected refusal at "${expected.stage}" but it was at "${result.stage}".`);
    }
    if (observed.handovers > 0) {
      mismatches.push("Expected no handover comment after a refusal.");
    }
  }

  if (
    plan.expectedLastStepAgentRuns !== undefined &&
    observed.lastStepAgentRuns !== plan.expectedLastStepAgentRuns
  ) {
    mismatches.push(
      `Expected ${String(plan.expectedLastStepAgentRuns)} implementer run(s) in the final step but saw ${String(observed.lastStepAgentRuns)}.`,
    );
  }

  const knownStageLabels = stageLabelsOf(labels);
  const activeStageLabels = observed.labels.filter((label) => knownStageLabels.includes(label));
  if (activeStageLabels.join(",") !== (plan.stageLabel ?? "")) {
    mismatches.push(
      `Expected stage label "${plan.stageLabel ?? "none"}" but found "${activeStageLabels.join(", ") || "none"}".`,
    );
  }

  const commitCount = observed.remoteCommits === null ? null : observed.remoteCommits.length;
  if (commitCount !== plan.remoteCommits) {
    mismatches.push(
      `Expected ${plan.remoteCommits === null ? "no remote branch" : `${String(plan.remoteCommits)} commits on the remote branch`} but found ${commitCount === null ? "no remote branch" : String(commitCount)}.`,
    );
  }

  if (observed.agentSecretNames !== null && observed.agentSecretNames.some((secret) => /^(GH|GITHUB)_/i.test(secret))) {
    mismatches.push(`The agent could see a GitHub credential: ${observed.agentSecretNames.join(", ")}.`);
  }
  if (observed.agentSecretNames !== null && observed.agentSecretNames.length !== 1) {
    mismatches.push(
      `Expected the agent to see exactly one provider credential but it saw: ${observed.agentSecretNames.join(", ") || "none"}.`,
    );
  }

  return { matched: mismatches.length === 0, mismatches };
};

export const SIMULATED_REPO = "example-org/greeting-tools";
export const SIMULATED_ISSUE_ID = "7";
const SIMULATED_SPEC_ID = "2";

/** Fixture ticket queue used by built-in simulation scenarios. */
export const simulatedQueue = (labels: LabelVocabulary = DEFAULT_LABELS): TrackedTicket[] => [
  {
    id: SIMULATED_SPEC_ID,
    displayId: `#${SIMULATED_SPEC_ID}`,
    title: "Spec: Greeting tools",
    state: "open",
    labels: [labels.readyForHuman],
    parentId: null,
    subIssueCount: 1,
    body: "Small shell tools that greet people. Never auto-merge. Test each tool at its command line.",
    blockedBy: { status: "loaded", items: [] },
    blocking: { status: "loaded", items: [] },
  },
  {
    id: SIMULATED_ISSUE_ID,
    displayId: `#${SIMULATED_ISSUE_ID}`,
    title: "Add a greeting command",
    state: "open",
    labels: [labels.readyForAgent, labels.run],
    parentId: SIMULATED_SPEC_ID,
    subIssueCount: 0,
    body: "## What to build\n\nA command that greets.\n\n## Acceptance criteria\n\n- [ ] `sh greeting.sh` prints `hello`.\n- [ ] A script in `tests/` checks it.",
    blockedBy: { status: "loaded", items: [] },
    blocking: { status: "loaded", items: [] },
  },
];

export interface ScenarioStepRunOptions {
  readonly ticketId: string;
  readonly behaviour: ImplementerBehaviour;
  readonly reviewerBehaviour?: ReviewerBehaviour;
  readonly fixerBehaviour?: FixerBehaviour;
  readonly unverifiedImplementModel?: boolean;
  readonly crashDuringVerify?: boolean;
}

export interface ScenarioWorld {
  readonly run: (options: ScenarioStepRunOptions) => Promise<RunTicketResult>;
  readonly moveBase: () => Promise<unknown>;
  readonly removeLabel: (ticketId: string, label: string) => void;
  readonly labels: (ticketId: string) => readonly string[];
  readonly handovers: (ticketId: string) => number;
  readonly baseTip: () => Promise<string>;
  readonly remoteBranch: (
    branch: string,
    since: string,
  ) => Promise<{ readonly tip: string; readonly subjects: readonly string[] } | null>;
  readonly lastAgentOutput: () => readonly string[] | null;
  readonly agentRunCount: () => number;
}

export interface ScenarioRun {
  readonly scenario: ImplementScenario;
  readonly plan: ImplementScenarioPlan;
  readonly steps: readonly { readonly label: string; readonly result: RunTicketResult }[];
  readonly observed: ScenarioObservation;
  readonly check: ScenarioEvaluation;
}

export const playImplementScenario = async (
  scenario: ImplementScenario,
  world: ScenarioWorld,
  log: (line: string) => void = () => undefined,
  labels: LabelVocabulary = DEFAULT_LABELS,
): Promise<ScenarioRun> => {
  const plan = PLANS[scenario];
  const initialBase = await world.baseTip();
  const steps: { label: string; result: RunTicketResult }[] = [];
  let lastStepAgentRuns = 0;

  for (const step of plan.steps) {
    if (step.before === "move-base-and-hand-back") {
      log("A maintainer pushes a commit to main.");
      await world.moveBase();
    }
    if (step.before !== undefined) {
      log(`A maintainer removes ${labels.blocked} to hand the ticket back.`);
      world.removeLabel(SIMULATED_ISSUE_ID, labels.blocked);
    }
    const runsBefore = world.agentRunCount();
    log(`${step.label}: scripted agent behaviour "${step.behaviour}".`);
    const result = await world.run({
      ticketId: SIMULATED_ISSUE_ID,
      behaviour: step.behaviour,
      ...(step.reviewerBehaviour === undefined ? {} : { reviewerBehaviour: step.reviewerBehaviour }),
      ...(step.fixerBehaviour === undefined ? {} : { fixerBehaviour: step.fixerBehaviour }),
      ...(step.unverifiedImplementModel === true ? { unverifiedImplementModel: true } : {}),
      ...(step.crashDuringVerify === true ? { crashDuringVerify: true } : {}),
    });
    lastStepAgentRuns = world.agentRunCount() - runsBefore;
    log(`${step.label}: ${result.outcome}.`);
    steps.push({ label: step.label, result });
  }

  const last = steps.at(-1);
  if (last === undefined) throw new Error(`Scenario "${scenario}" has no steps.`);

  const remote = await world.remoteBranch(factoryBranch(SIMULATED_ISSUE_ID), initialBase);
  const output = world.lastAgentOutput();
  const observed: ScenarioObservation = {
    labels: world.labels(SIMULATED_ISSUE_ID),
    remoteCommits: remote?.subjects ?? null,
    remoteTip: remote?.tip ?? null,
    handovers: world.handovers(SIMULATED_ISSUE_ID),
    agentSecretNames: output === null ? null : (readSimulationReport(output)?.visibleSecretNames ?? []),
    lastStepAgentRuns,
  };

  return {
    scenario,
    plan,
    steps,
    observed,
    check: evaluateImplementScenario(scenario, last.result, observed, labels),
  };
};

const describeHandover = (
  { handover }: BlockedResult,
  secrets: readonly string[],
  labels: LabelVocabulary,
): string[] => {
  if (handover.labelled && handover.commented) {
    return [`**Blocked.** The ticket is labelled \`${labels.blocked}\` and has a handover comment.`];
  }
  const label = handover.labelled
    ? `The ticket is labelled \`${labels.blocked}\``
    : `The ticket could **not** be labelled \`${labels.blocked}\``;
  const comment = handover.commented ? "it has a handover comment" : "the handover comment could **not** be posted";
  return [
    `**Blocked, and the handover is incomplete.** ${label}, and ${comment}.`,
    "",
    "```text",
    ...handover.failures.map((failure) => fenceSafe(failure, secrets)),
    "```",
  ];
};

export interface DescribeResultOptions {
  /**
   * True in split-stage CI (`Engineer` job), where `Plan & Claim` has already
   * claimed the ticket and `Settle Ticket` will label it blocked and comment.
   */
  readonly splitStage?: boolean;
}

export const describeResult = (
  result: RunTicketResult,
  secrets: readonly string[],
  labels: LabelVocabulary = DEFAULT_LABELS,
  options: DescribeResultOptions = {},
): string[] => {
  if (result.outcome === "refused") {
    const headline =
      options.splitStage === true
        ? `**Refused** at \`${result.stage}\`. The ticket was already claimed by Plan & Claim; Settle Ticket will label it \`${labels.blocked}\` and post a handover comment. No commits were pushed.`
        : `**Refused** at \`${result.stage}\`, before any claim. Nothing was labelled, commented on, or pushed.`;
    return [
      headline,
      "",
      "```text",
      ...result.reasons.map((reason) => fenceSafe(reason, secrets)),
      "```",
    ];
  }
  if (result.outcome === "published") {
    const checkSummary =
      result.checkReport.status === "reported"
        ? `independent review check reported (\`${result.checkReport.externalId}\`)`
        : result.checkReport.status === "failed"
          ? `check reporting failed (\`${result.checkReport.code}\`: ${fenceSafe(result.checkReport.detail, secrets)})`
          : `check reporting skipped (${result.checkReport.reason})`;
    return [
      `**Published.** PR #${String(result.pull.number)} (${result.publishAction}) for \`${result.branch}\` at \`${shortSha(result.head)}\`.`,
      "",
      `- Base: \`${result.base.branch}\` at \`${shortSha(result.base.sha)}\`.`,
      `- PR copy: \`${result.prCopy.mode}\` (auto-merge: disabled).`,
      `- Review check: ${checkSummary}.`,
      ...(result.pullLinkWarning === undefined ? [] : [`- Warning: ${fenceSafe(result.pullLinkWarning, secrets)}`]),
      `- Next: ${result.next}.`,
    ];
  }
  if (result.outcome === "approved") {
    return [
      `**Approved.** \`${result.branch}\` at \`${shortSha(result.head)}\` passed verification and independent review (${String(result.fixCyclesRun)} fix cycle(s)).`,
      "",
      `- Base: \`${result.base.branch}\` at \`${shortSha(result.base.sha)}\`.`,
      `- ${result.resumed ? "Resumed an existing branch" : "Created the branch"}${result.resumedFromCheckpoint ? " (resumed from checkpoint)" : ""}; ${String(result.newCommits)} new commit(s).`,
      `- Reviewer: \`${result.approval.reviewerHarness}\` / \`${result.approval.reviewerModelId}\` (round ${String(result.approval.approvedRound)}).`,
      "- Next: PR copy & publication.",
    ];
  }
  if (result.outcome === "needs-fix") {
    return [
      `**Needs fix.** \`${result.branch}\` at \`${shortSha(result.head)}\` has ${String(result.remainingFindings.length)} review finding(s) to address.`,
      "",
      `- Base: \`${result.base.branch}\` at \`${shortSha(result.base.sha)}\`.`,
      `- Remaining findings: ${result.remainingFindings.map((f) => `\`${f.id}\``).join(", ") || "none"}.`,
      "- Next: bounded fix cycle.",
    ];
  }
  if (result.outcome === "ready-for-review") {
    return [
      `**Ready for review.** \`${result.branch}\` at \`${shortSha(result.head)}\` passed verification and is published.`,
      "",
      `- Base: \`${result.base.branch}\` at \`${shortSha(result.base.sha)}\`.`,
      `- ${result.resumed ? "Resumed an existing branch" : "Created the branch"}${result.resumedFromCheckpoint ? " (resumed from checkpoint)" : ""}; ${String(result.newCommits)} new commit(s).`,
      "- Next: independent review.",
    ];
  }
  return [
    ...describeHandover(result, secrets, labels),
    "",
    `- Branch: ${describePublished(result)}.`,
    ...(result.recoveryRef === undefined ? [] : [`- Recovery ref: \`${result.recoveryRef}\`.`]),
    ...(result.base === null ? [] : [`- Base: \`${result.base.branch}\` at \`${shortSha(result.base.sha)}\`.`]),
    `- Verification check: ${describeCheck(result.check)}.`,
    "",
    ...renderReasons(result.reasons, secrets, (code) => `\`${code}\``),
    ...renderRemainingFindings(result.remainingFindings ?? result.review?.remainingFindings ?? [], secrets),
  ];
};

export interface ImplementSummaryInput {
  readonly scenario: ImplementScenario;
  readonly plan: ImplementScenarioPlan;
  readonly steps: readonly { readonly label: string; readonly result: RunTicketResult }[];
  readonly observed: ScenarioObservation;
  readonly check: ScenarioEvaluation;
  readonly keptAt: string | null;
  readonly secrets: readonly string[];
  readonly labels?: LabelVocabulary;
}

/** Renders a redacted Markdown summary for a simulated delivery scenario. */
export const renderImplementSummary = ({
  scenario,
  plan,
  steps,
  observed,
  check,
  keptAt,
  secrets,
  labels = DEFAULT_LABELS,
}: ImplementSummaryInput): string => {
  const lines = [
    `## Sandcastle delivery simulation: ${scenario}`,
    "",
    check.matched ? "**Verdict:** PASS — behaved as expected" : "**Verdict:** FAIL — did not behave as expected",
    "",
    ...check.mismatches.map((mismatch) => `- ${fenceSafe(mismatch, secrets)}`),
    ...(check.mismatches.length > 0 ? [""] : []),
    plan.description,
    "",
    "Zero secrets and zero model spend: scripted harness, in-memory tracker double, and temporary git repository.",
    "",
  ];
  for (const step of steps) {
    lines.push(`### ${step.label}`, "", ...describeResult(step.result, secrets, labels), "");
  }
  lines.push(
    "### Afterwards",
    "",
    `- Ticket labels: ${observed.labels.map((label) => `\`${label}\``).join(", ") || "none"}.`,
    `- Handover comments: ${String(observed.handovers)}.`,
    `- Credentials visible to agent: ${observed.agentSecretNames === null ? "no agent ran" : observed.agentSecretNames.map((name) => `\`${name}\``).join(", ") || "none"}.`,
  );
  if (observed.remoteCommits === null) {
    lines.push("- Remote branch: not created.", "");
  } else {
    lines.push(
      `- Remote branch at \`${shortSha(observed.remoteTip ?? "")}\`, newest commit first:`,
      "",
      "```text",
      ...observed.remoteCommits.map((subject) => fenceSafe(subject, secrets)),
      "```",
      "",
    );
  }
  if (keptAt !== null) {
    lines.push(`Temporary project kept at \`${keptAt}\` (remote: \`origin.git\`).`, "");
  }
  return lines.join("\n");
};
