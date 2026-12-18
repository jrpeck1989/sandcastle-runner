/**
 * Opt-in bookend around one delivery run for an external run ledger.
 *
 * `begin` is called before the run does anything. `end` is called whenever
 * `begin` succeeded, whatever the run then did: published, blocked, refused, or
 * threw. The ledger only observes. A ledger failure becomes a warning and never
 * stops a run or changes its result.
 *
 * Payloads are plain JSON with no vendor-specific names. `runId` ties the two
 * calls together. Pure core module: `src/adapters/ledger-command.ts` runs
 * configured commands; programs embedding this library can pass callbacks.
 */
import { errorMessage, withDeadline } from "./bounded-sandbox.ts";
import type { RunMode } from "./claim-gate.ts";
import type { ResolvedRunnerConfig } from "./config-schema.ts";
import type { RunTicketResult } from "./delivery-engine.ts";
import type { Clock } from "./engine-ports.ts";
import type { HarnessId, Role } from "./harness-registry.ts";
import { redactStrings, sanitise } from "./redaction.ts";
import { summariseUsage, type RunUsageSummary, type UsageRecord } from "./usage-summary.ts";

export const LEDGER_PAYLOAD_VERSION = 1;
export const DEFAULT_LEDGER_TIMEOUT_MS = 60_000;
const REASON_MAX_CHARS = 1_000;

export interface LedgerRunStart {
  readonly runId: string;
  readonly repositoryId: string;
  readonly ticketId: string;
  readonly mode: RunMode;
  readonly roles: readonly { readonly role: Role; readonly harness: HarnessId; readonly modelId: string }[];
}

/** The harness and model each active role is configured to use. */
export const ledgerRoles = ({ roles }: Pick<ResolvedRunnerConfig, "roles">): LedgerRunStart["roles"] =>
  [roles.implement, roles.review, roles.fix, ...(roles["pr-writer"] === undefined ? [] : [roles["pr-writer"]])].map(
    ({ role, harness, modelId }) => ({ role, harness, modelId }),
  );

export interface LedgerBeginPayload extends LedgerRunStart {
  readonly schemaVersion: typeof LEDGER_PAYLOAD_VERSION;
  readonly phase: "begin";
  readonly startedAt: string;
}

/** Only the artifacts this run produced or reached; absent keys mean "none". */
export interface LedgerArtifacts {
  readonly branch?: string;
  readonly baseBranch?: string;
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly recoveryRef?: string;
  readonly pullRequest?: { readonly number: number; readonly url: string; readonly action: string };
  readonly checkRun?: { readonly id: number; readonly name: string };
}

export interface LedgerEndPayload extends LedgerRunStart {
  readonly schemaVersion: typeof LEDGER_PAYLOAD_VERSION;
  readonly phase: "end";
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  /** `failed` means the run threw before it could reach one of the engine's own outcomes. */
  readonly outcome: RunTicketResult["outcome"] | "failed";
  readonly reasons: readonly { readonly code: string; readonly detail: string }[];
  readonly usage: RunUsageSummary;
  readonly artifacts: LedgerArtifacts;
}

/** Either side may be left out. A missing `begin` counts as a successful one. */
export interface RunLedgerHook {
  begin?(payload: LedgerBeginPayload): Promise<void>;
  end?(payload: LedgerEndPayload): Promise<void>;
}

export interface WithRunLedgerOptions {
  readonly ledger?: RunLedgerHook | undefined;
  readonly start: LedgerRunStart;
  readonly clock: Clock;
  readonly secrets: readonly string[];
  /** Read once, when the run has finished. */
  readonly usage: () => readonly UsageRecord[];
  readonly timeoutMs?: number;
  readonly onWarning?: (warning: string) => void;
}

const artifactsOf = (result: RunTicketResult): LedgerArtifacts => {
  if (result.outcome === "refused") return {};
  return {
    branch: result.branch,
    ...(result.base === null ? {} : { baseBranch: result.base.branch, baseSha: result.base.sha }),
    ...(result.head === null ? {} : { headSha: result.head }),
    ...(result.outcome === "blocked" && result.recoveryRef !== undefined ? { recoveryRef: result.recoveryRef } : {}),
    ...(result.outcome === "published"
      ? {
          pullRequest: { number: result.pull.number, url: result.pull.url, action: result.publishAction },
          ...(result.checkReport.status === "reported"
            ? { checkRun: { id: result.checkReport.checkRun.id, name: result.checkReport.checkName } }
            : {}),
        }
      : {}),
  };
};

const reasonsOf = (result: RunTicketResult): LedgerEndPayload["reasons"] => {
  if (result.outcome === "refused") return result.reasons.map((detail) => ({ code: `refused-${result.stage}`, detail }));
  return result.outcome === "blocked" ? result.reasons : [];
};

/** Runs `work` between the ledger's `begin` and `end`. Only `work`'s own error is ever thrown. */
export const withRunLedger = async (
  options: WithRunLedgerOptions,
  work: () => Promise<RunTicketResult>,
): Promise<RunTicketResult> => {
  const { ledger, clock, secrets } = options;
  if (ledger === undefined) return work();

  const call = async (phase: "begin" | "end", send: () => Promise<void> | undefined): Promise<boolean> => {
    try {
      await withDeadline(`ledger ${phase}`, options.timeoutMs ?? DEFAULT_LEDGER_TIMEOUT_MS, async () => send());
      return true;
    } catch (error) {
      try {
        options.onWarning?.(`The run ledger's ${phase} step failed: ${sanitise(errorMessage(error), secrets, REASON_MAX_CHARS)}`);
      } catch {
        // A broken warning logger must not break the run.
      }
      return false;
    }
  };

  const startedMs = clock.nowMs();
  const startedAt = clock.nowIso();
  const begun = await call("begin", () =>
    ledger.begin?.(
      redactStrings({ schemaVersion: LEDGER_PAYLOAD_VERSION, phase: "begin", ...options.start, startedAt }, secrets),
    ),
  );

  const finish = async (
    outcome: LedgerEndPayload["outcome"],
    reasons: LedgerEndPayload["reasons"],
    artifacts: LedgerArtifacts,
  ): Promise<void> => {
    if (!begun) return;
    await call("end", () =>
      ledger.end?.(
        redactStrings(
          {
            schemaVersion: LEDGER_PAYLOAD_VERSION,
            phase: "end",
            ...options.start,
            startedAt,
            finishedAt: clock.nowIso(),
            durationMs: clock.nowMs() - startedMs,
            outcome,
            reasons: reasons.map(({ code, detail }) => ({ code, detail: sanitise(detail, secrets, REASON_MAX_CHARS) })),
            usage: summariseUsage(options.usage()),
            artifacts,
          },
          secrets,
        ),
      ),
    );
  };

  let result: RunTicketResult;
  try {
    result = await work();
  } catch (error) {
    await finish("failed", [{ code: "run-error", detail: errorMessage(error) }], {});
    throw error;
  }
  await finish(result.outcome, reasonsOf(result), artifactsOf(result));
  return result;
};
