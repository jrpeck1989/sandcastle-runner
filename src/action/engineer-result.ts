/** Turns a finished Engineer run, simulated or live, into the result of its GitHub Actions job. */
import type { CliResult } from "../cli/index.ts";
import { writeRunSummary } from "../cli/run-output.ts";
import { annotationCommand, errorCommand, type EngineerRoleScope } from "../core/action-stages.ts";
import { isReviewRejection, type RunTicketResult } from "../core/delivery-engine.ts";
import { renderStageSummaryTable, type EngineerStageMetric } from "../core/engineer-observability.ts";
import { describeResult } from "../core/implement-scenarios.ts";
import type { LabelVocabulary } from "../core/issue-tracker.ts";

export interface EngineerJobInput {
  readonly result: RunTicketResult;
  readonly roleScope: EngineerRoleScope;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly secrets: readonly string[];
  readonly labels?: LabelVocabulary;
  readonly stageMetrics?: readonly EngineerStageMetric[];
}

/**
 * A rejection passes the job with `approved=false`, which already keeps PR Writer
 * and Publish from running. Failing it would offer "Re-run failed jobs", and that
 * would review the same unchanged commit again until a reviewer let it through.
 */
export const finishEngineerJob = ({
  result,
  roleScope,
  env,
  secrets,
  labels,
  stageMetrics,
}: EngineerJobInput): CliResult => {
  const stageTable =
    stageMetrics !== undefined && stageMetrics.length > 0 ? renderStageSummaryTable(stageMetrics, secrets) : "";
  const markdown = [
    `## Sandcastle engineer (${roleScope}, ${result.displayId})`,
    "",
    ...describeResult(result, secrets, labels, { splitStage: true }),
    "",
    ...(stageTable === "" ? [] : [stageTable]),
  ].join("\n");
  writeRunSummary(markdown, { env });
  if (isReviewRejection(result)) {
    const notice = annotationCommand("warning", "The independent review did not approve this change, so nothing will be published.");
    return { exitCode: 0, stdout: `${notice}${markdown}`, stderr: "" };
  }
  if (result.outcome === "blocked" || result.outcome === "refused") {
    return { exitCode: 1, stdout: `${errorCommand(`Engineer (${roleScope}) finished with outcome "${result.outcome}".`)}${markdown}`, stderr: "" };
  }
  return { exitCode: 0, stdout: markdown, stderr: "" };
};
