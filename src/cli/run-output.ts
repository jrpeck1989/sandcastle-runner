/** Output shared by the simulated and local forms of `sandcastle-runner run`. */
import { appendFileSync } from "node:fs";
import type { RunTicketResult } from "../core/delivery-engine.ts";
import { sanitise } from "../core/redaction.ts";
import type { CliResult } from "./index.ts";
import type { RunCliOptions } from "./run.ts";

/** A run that stopped before any claim, with nothing spent. */
export const refuseToStart = (problems: readonly string[], secrets: readonly string[], json: boolean): CliResult => {
  const reasons = problems.map((problem) => sanitise(problem, secrets, 1_000));
  return json
    ? { exitCode: 1, stdout: `${JSON.stringify({ outcome: "refused", stage: "startup", reasons }, null, 2)}\n`, stderr: "" }
    : { exitCode: 1, stdout: "", stderr: `${reasons.join("\n")}\n` };
};

export const exitCodeFor = (result: RunTicketResult): 0 | 1 =>
  result.outcome === "ready-for-review" ||
  result.outcome === "needs-fix" ||
  result.outcome === "approved" ||
  (result.outcome === "published" && result.checkReport.status !== "failed")
    ? 0
    : 1;

export const writeRunSummary = (markdown: string, options: RunCliOptions): void => {
  if (options.writeStepSummary !== undefined) {
    options.writeStepSummary(markdown);
    return;
  }
  const summaryPath = (options.env ?? process.env).GITHUB_STEP_SUMMARY;
  if (summaryPath !== undefined && summaryPath !== "") appendFileSync(summaryPath, markdown);
};

export const formatRunTicketJson = (result: RunTicketResult) => {
  if (result.outcome === "refused") {
    return {
      outcome: result.outcome,
      ticketId: result.ticketId,
      displayId: result.displayId,
      stage: result.stage,
      reasons: result.reasons,
    };
  }
  if (result.outcome === "blocked") {
    return {
      outcome: result.outcome,
      ticketId: result.ticketId,
      displayId: result.displayId,
      branch: result.branch,
      head: result.head,
      reasons: result.reasons,
      ...(result.recoveryRef === undefined ? {} : { recoveryRef: result.recoveryRef }),
      handover: result.handover,
    };
  }
  if (result.outcome === "needs-fix") {
    return {
      outcome: result.outcome,
      ticketId: result.ticketId,
      displayId: result.displayId,
      branch: result.branch,
      base: result.base,
      head: result.head,
      fixCyclesRun: result.fixCyclesRun,
      remainingFindings: result.remainingFindings.map((f) => f.id),
      next: result.next,
    };
  }
  if (result.outcome === "ready-for-review") {
    return {
      outcome: result.outcome,
      ticketId: result.ticketId,
      displayId: result.displayId,
      branch: result.branch,
      base: result.base,
      head: result.head,
      next: result.next,
    };
  }
  if (result.outcome === "approved") {
    return {
      outcome: result.outcome,
      ticketId: result.ticketId,
      displayId: result.displayId,
      branch: result.branch,
      base: result.base,
      head: result.head,
      fixCyclesRun: result.fixCyclesRun,
      approval: result.approval,
      next: result.next,
    };
  }
  return {
    outcome: result.outcome,
    ticketId: result.ticketId,
    displayId: result.displayId,
    branch: result.branch,
    base: result.base,
    head: result.head,
    fixCyclesRun: result.fixCyclesRun,
    publishAction: result.publishAction,
    autoMerge: result.autoMerge,
    pull: {
      number: result.pull.number,
      url: result.pull.url,
      title: result.pull.title,
      baseRef: result.pull.baseRef,
      baseSha: result.pull.baseSha,
      headRef: result.pull.headRef,
      headSha: result.pull.headSha,
    },
    prCopy: {
      mode: result.prCopy.mode,
      reviewRecordIncluded: result.prCopy.reviewRecordIncluded,
      warnings: result.prCopy.warnings,
      neutralisedClosingKeywords: result.prCopy.neutralisedClosingKeywords,
    },
    checkReport: result.checkReport,
    stageUpdated: result.stageUpdated,
    ...(result.pullLinkWarning === undefined ? {} : { pullLinkWarning: result.pullLinkWarning }),
    next: result.next,
  };
};
