/**
 * Runs the configured external ledger commands.
 *
 * Each command gets its payload as JSON on stdin. It runs with a cleared
 * environment plus only the host variables the project config names, so model
 * and repository credentials never reach it.
 */
import type { BookendConfig } from "../core/config-schema.ts";
import type { LedgerBeginPayload, LedgerEndPayload, RunLedgerHook } from "../core/run-ledger.ts";
import { pickEnv } from "./notifiers.ts";
import { runProcess } from "./process-run.ts";

/** Shorter than the core deadline, so a stuck command is killed rather than abandoned. */
export const DEFAULT_LEDGER_COMMAND_TIMEOUT_MS = 45_000;

export interface LedgerCommandHookOptions {
  readonly beginCommand?: string;
  readonly endCommand?: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Names of the host variables the commands may read. */
  readonly forwardEnv?: readonly string[];
  readonly timeoutMs?: number;
}

export const createLedgerCommandHook = (options: LedgerCommandHookOptions): RunLedgerHook => {
  const invoke = async (command: string, payload: LedgerBeginPayload | LedgerEndPayload): Promise<void> => {
    const run = await runProcess({
      cwd: options.cwd,
      command,
      stdin: JSON.stringify(payload),
      env: {
        ...pickEnv(options.env, ["PATH", ...(options.forwardEnv ?? [])]),
        SANDCASTLE_LEDGER_PHASE: payload.phase,
        SANDCASTLE_RUN_ID: payload.runId,
      },
      timeoutMs: options.timeoutMs ?? DEFAULT_LEDGER_COMMAND_TIMEOUT_MS,
    });
    if (run.timedOut) throw new Error("the ledger command timed out");
    if (run.exitCode !== 0) {
      throw new Error(`the ledger command exited with ${String(run.exitCode ?? run.error)}: ${run.lines.slice(-3).join(" ")}`);
    }
  };
  const { beginCommand, endCommand } = options;
  return {
    ...(beginCommand === undefined ? {} : { begin: (payload: LedgerBeginPayload) => invoke(beginCommand, payload) }),
    ...(endCommand === undefined ? {} : { end: (payload: LedgerEndPayload) => invoke(endCommand, payload) }),
  };
};

/** The hook for a project's `bookend` section, or undefined when it is switched off. */
export const ledgerHookFromConfig = (
  bookend: BookendConfig,
  host: Pick<LedgerCommandHookOptions, "cwd" | "env">,
): RunLedgerHook | undefined =>
  bookend.enabled
    ? createLedgerCommandHook({
        ...host,
        ...(bookend.beginCommand === undefined ? {} : { beginCommand: bookend.beginCommand }),
        ...(bookend.endCommand === undefined ? {} : { endCommand: bookend.endCommand }),
        ...(bookend.env === undefined ? {} : { forwardEnv: bookend.env }),
      })
    : undefined;
