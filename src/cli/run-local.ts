/** `sandcastle-runner run --profile local`: one real ticket on this machine. */
import { runLocalProfile, type LocalProfileOptions } from "../adapters/local-profile.ts";
import { errorMessage } from "../core/bounded-sandbox.ts";
import { describeResult } from "../core/implement-scenarios.ts";
import { queuePolicyFromConfig } from "../core/issue-tracker.ts";
import { sanitise, secretValuesFrom } from "../core/redaction.ts";
import type { RunUsageSummary } from "../core/usage-summary.ts";
import type { CliResult } from "./index.ts";
import { exitCodeFor, formatRunTicketJson, refuseToStart, writeRunSummary } from "./run-output.ts";
import type { RunCliOptions } from "./run.ts";

type LocalFlags = Pick<
  LocalProfileOptions,
  "config" | "repo" | "runtime" | "stateDir" | "baseOverride" | "stopAfterVerify" | "stopAfterReview"
> & { readonly ticketId?: string; readonly json: boolean };

const describeUsage = ({ totals, byHarness }: RunUsageSummary): string[] =>
  totals.invocations === 0
    ? []
    : [
        "",
        `- Model calls: ${String(totals.invocations)}, ${String(totals.totalTokens)} tokens, ${
          totals.reportedCostUsd === null
            ? "no cost reported"
            : `${totals.costComplete ? "" : "at least "}$${totals.reportedCostUsd.toFixed(2)} reported`
        } (${byHarness.map(({ harness }) => harness).join(", ")}).`,
      ];

/** The first Ctrl-C or SIGTERM hands the ticket back cleanly. A second one ends the process at once. */
const interruptOnSignal = (): { readonly signal: AbortSignal; readonly dispose: () => void } => {
  const controller = new AbortController();
  const abort = () => {
    dispose();
    controller.abort();
  };
  const dispose = () => {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  };
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  return { signal: controller.signal, dispose };
};

export const runLocalDelivery = async (flags: LocalFlags, options: RunCliOptions): Promise<CliResult> => {
  const env = options.env ?? process.env;
  const secrets = secretValuesFrom(env);
  const { ticketId, json, ...profile } = flags;
  if (ticketId === undefined) {
    return refuseToStart(["Missing ticket identifier: pass --ticket <id>."], secrets, json);
  }

  const signals = options.interrupt === undefined ? interruptOnSignal() : undefined;
  try {
    const outcome = await runLocalProfile({
      ...profile,
      ticketId,
      cwd: options.cwd ?? process.cwd(),
      env,
      ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
      ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
      interrupt: options.interrupt ?? signals?.signal ?? new AbortController().signal,
    });
    if (!outcome.started) return refuseToStart(outcome.problems, secrets, json);

    const { result, usage } = outcome;
    const exitCode = exitCodeFor(result);
    const markdown = [
      `## Sandcastle local run (${result.displayId})`,
      "",
      ...describeResult(result, secrets, queuePolicyFromConfig(flags.config).labels),
      ...describeUsage(usage),
      "",
    ].join("\n");
    // A configured step-summary alert already covers these two outcomes.
    const alerted =
      (result.outcome === "published" || result.outcome === "blocked") &&
      flags.config.notifier.targets.some(({ type }) => type === "github-summary");
    if (!json && !alerted) writeRunSummary(markdown, options);
    return {
      exitCode,
      stdout: json ? `${JSON.stringify({ ...formatRunTicketJson(result), usage }, null, 2)}\n` : markdown,
      stderr: "",
    };
  } catch (error) {
    const reason = sanitise(`The local run stopped on an error: ${errorMessage(error)}`, secrets, 1_000);
    return json
      ? { exitCode: 1, stdout: `${JSON.stringify({ outcome: "failed", ticketId, reasons: [reason] }, null, 2)}\n`, stderr: "" }
      : { exitCode: 1, stdout: "", stderr: `${reason}\n` };
  } finally {
    signals?.dispose();
  }
};
