/**
 * Why an Engineer job stopped, as a closed list that is safe to pass between jobs.
 *
 * Settle Ticket comments on the ticket from job outputs, so it must never repeat
 * text an Engineer job wrote. The job sends one of these names instead, and this
 * module owns every word a reader sees.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import { isReviewRejection, type RunTicketResult } from "./delivery-engine.ts";

export const ENGINEER_FAILURE_KINDS = [
  "preflight-selection",
  "preflight-model-ids",
  "preflight-access",
  "preflight-probe",
  "image-pull",
  "docker-unavailable",
  "check-failed",
  "review-rejected",
  "blocked",
  "failed",
] as const;
export type EngineerFailureKind = (typeof ENGINEER_FAILURE_KINDS)[number];

/** Accepts only an exact name from the list. Anything else counts as not reported. */
export const parseEngineerFailureKind = (value: unknown): EngineerFailureKind | undefined =>
  ENGINEER_FAILURE_KINDS.find((kind) => kind === value);

/** The `failure_kind` output for a finished Engineer run. Empty when the run did not fail. */
export const engineerFailureKind = (result: RunTicketResult): EngineerFailureKind | "" => {
  if (result.outcome === "refused") {
    const stage = result.preflight?.stage;
    return stage === undefined || stage === "ready" ? "failed" : `preflight-${stage}`;
  }
  if (result.outcome !== "blocked") return "";
  if (isReviewRejection(result)) return "review-rejected";
  return result.reasons.some(({ code }) => code === "checks-failed" || code === "checks-tampered") ? "check-failed" : "blocked";
};

// A re-run reads the config that Plan & Claim saved, so it never sees a later config change.
const CONFIG_NEEDS_NEW_RUN = "A re-run keeps this run's configuration, so start over after you change it.";

const EXPLANATIONS: Readonly<Record<EngineerFailureKind, string>> = {
  "preflight-selection": `Preflight stopped at \`selection\`: a role this job runs has no model assigned. ${CONFIG_NEEDS_NEW_RUN}`,
  "preflight-model-ids": `Preflight stopped at \`model-ids\`: a configured model is not marked as verified, or its harness is not enabled for live runs. ${CONFIG_NEEDS_NEW_RUN}`,
  "preflight-access":
    "Preflight stopped at `access`: a required provider credential is missing or invalid. Check the provider secrets in the repository's settings and in the workflow that calls the runner.",
  "preflight-probe":
    "Preflight stopped at `probe`: the test prompt to a configured model did not pass. The provider may have refused the credential or the model, or it may be unavailable.",
  "image-pull": "The sandbox container image could not be pulled, so no model ran. Check the image name and that the registry can be reached.",
  "docker-unavailable": "The container runtime was not available on the GitHub Actions runner, so no model ran.",
  "check-failed": "The project's check command did not pass on the change.",
  "review-rejected": "The independent review did not approve the change.",
  blocked: "The run started but could not finish the ticket. The run below lists the reasons.",
  failed: "The job stopped on an error. The run below has the message.",
};

/** A sentence or two on the cause, for a ticket comment. */
export const explainEngineerFailure = (kind: EngineerFailureKind): string => EXPLANATIONS[kind];
