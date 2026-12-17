/**
 * Registry of built-in harness adapters and Sandcastle `AgentProvider` bridge.
 *
 * Registers all four first-class built-in adapters (`claude-code`, `codex`,
 * `antigravity`, and `opencode`) behind the shared `HarnessAdapter` contract.
 */
import type { AgentProvider } from "@ai-hero/sandcastle";
import type { HarnessId } from "../core/harness-registry.ts";
import {
  createMultiHarnessRunner,
  type HarnessAdapter,
  type HarnessCommandExecutor,
  type HarnessErrorCode,
  type HarnessInvocation,
  type HarnessLimitReport,
} from "../core/harness-runner.ts";
import { antigravityAdapter } from "./antigravity.ts";
import { claudeCodeAdapter } from "./claude-code.ts";
import { codexAdapter } from "./codex.ts";
import { opencodeAdapter } from "./opencode.ts";

/** Built-in first-class harness adapters shipped with `sandcastle-runner`. */
export const BUILTIN_HARNESS_ADAPTERS: Readonly<Record<HarnessId, HarnessAdapter>> = {
  "claude-code": claudeCodeAdapter,
  codex: codexAdapter,
  antigravity: antigravityAdapter,
  opencode: opencodeAdapter,
};

/** Looks up a built-in harness adapter by ID. */
export const getBuiltinHarnessAdapter = (id: HarnessId): HarnessAdapter | undefined => BUILTIN_HARNESS_ADAPTERS[id];

export type SandcastleProviderBridgeResult =
  | { readonly ok: true; readonly provider: AgentProvider; readonly limitReport: HarnessLimitReport }
  | { readonly ok: false; readonly errorCode: HarnessErrorCode; readonly detail: string };

/**
 * Validates credentials and bridges a `HarnessAdapter` + `HarnessInvocation`
 * to a Sandcastle `AgentProvider` ready for sandboxed execution.
 */
export const toSandcastleAgentProvider = (
  adapter: HarnessAdapter,
  invocation: HarnessInvocation,
): SandcastleProviderBridgeResult => {
  const initial = adapter.prepareCommand(invocation);
  if (!initial.ok) {
    return { ok: false, errorCode: initial.errorCode, detail: initial.detail };
  }

  const provider: AgentProvider = {
    name: adapter.id,
    env: { ...initial.prepared.env },
    captureSessions: false,
    buildPrintCommand: ({ prompt }) => {
      const prepared = adapter.prepareCommand({ ...invocation, prompt });
      if (!prepared.ok) {
        throw new Error(`Failed to prepare ${adapter.id} command: ${prepared.detail}`);
      }
      return {
        command: prepared.prepared.command,
        ...(prepared.prepared.stdin !== undefined ? { stdin: prepared.prepared.stdin } : {}),
      };
    },
    parseStreamLine: (line) =>
      adapter.parseStreamLine(line).map((event) => {
        if (event.type === "text") return { type: "text" as const, text: event.text };
        if (event.type === "result") return { type: "result" as const, result: event.result };
        if (event.type === "error") return { type: "error" as const, message: event.message };
        if (event.type === "session_id") return { type: "session_id" as const, sessionId: event.sessionId };
        return { type: "tool_call" as const, name: event.name, args: event.args };
      }),
  };

  return {
    ok: true,
    provider,
    limitReport: initial.prepared.limitReport,
  };
};

/** Creates a multi-harness runner pre-wired with all built-in adapters. */
export const createDefaultMultiHarnessRunner = (
  executor: HarnessCommandExecutor,
  extraAdapters?: Readonly<Partial<Record<HarnessId, HarnessAdapter>>>,
) =>
  createMultiHarnessRunner(
    {
      ...BUILTIN_HARNESS_ADAPTERS,
      ...extraAdapters,
    },
    executor,
  );
