/**
 * Pure `SandboxRunner` port interface.
 *
 * Isolates the entire delivery engine and preflight layer from `@ai-hero/sandcastle`
 * and container runtime specifics. Consuming repositories and pure core modules
 * interact strictly with `SandboxRunner`, `SandboxExecRequest`, and `SandboxExecResult`.
 */
import type { PhaseLimits, SandboxRunOutcome, SandboxTimings, TeardownReport } from "./bounded-sandbox.ts";
import type { ContainerRuntime } from "./config-schema.ts";
import type { ExecutionLimits, HarnessId, ReasoningEffort } from "./harness-registry.ts";
import type { SandboxContainerSpec } from "./sandbox-policy.ts";

export type SandboxAgentMode = "probe" | "work" | "review";

/** Pure description of the command or harness invocation to execute inside a sandbox. */
export type SandboxAgentSpec =
  | {
      readonly kind: "command";
      readonly name: string;
      readonly command: string;
      readonly stdin?: string;
      readonly env: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "harness";
      readonly harness: HarnessId;
      readonly modelId: string;
      readonly effort?: ReasoningEffort;
      readonly mode: SandboxAgentMode;
      readonly limits: ExecutionLimits;
      readonly env: Readonly<Record<string, string>>;
      readonly jsonSchema?: Readonly<Record<string, unknown>>;
    };

export interface SandboxExecRequest {
  readonly repoDir: string;
  readonly branch: string;
  readonly baseBranch?: string;
  readonly spec: SandboxContainerSpec;
  /** Commands executed inside the container once ready; each is automatically wrapped in POSIX `timeout`. */
  readonly setupHooks?: readonly string[];
  readonly hookTimeoutSeconds?: number;
  readonly agent: SandboxAgentSpec;
  readonly prompt: string;
  readonly limits: PhaseLimits;
  readonly completionSignals?: readonly string[];
  readonly maxIterations?: number;
  readonly logPath?: string;
  readonly onLine?: (line: string) => void;
  readonly onLog?: (line: string) => void;
}

export interface SandboxExecResult {
  readonly outcome: SandboxRunOutcome;
  readonly lines: readonly string[];
  readonly exitCode: number | undefined;
  readonly timedOut: boolean;
  readonly completionSignal?: string;
  /** True when setup failed or teardown verification failed (even if fallback cleanup succeeded). */
  readonly sandboxFailed: boolean;
  readonly timings: SandboxTimings;
  readonly teardown: TeardownReport;
  readonly diagnostics: readonly string[];
  readonly error?: string;
}

export interface SandboxRunner {
  readonly runtime: ContainerRuntime;
  readonly run: (request: SandboxExecRequest) => Promise<SandboxExecResult>;
}
