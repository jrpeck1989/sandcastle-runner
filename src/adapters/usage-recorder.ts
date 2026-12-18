/**
 * Records what each harness invocation of a run consumed, by reading the same
 * output lines the engine judges through the harness adapters' own parsers.
 */
import type { ResolvedRunnerConfig } from "../core/config-schema.ts";
import type { AgentRunRequest, AgentRunResult } from "../core/git-workspace-port.ts";
import type { ExecutionLimits, ResolvedRoleAssignment } from "../core/harness-registry.ts";
import type { HarnessInvocationMode, HarnessUsage } from "../core/harness-runner.ts";
import type { ProbeFn } from "../core/preflight.ts";
import type { UsageRecord } from "../core/usage-summary.ts";
import { BUILTIN_HARNESS_ADAPTERS } from "./harness-adapters.ts";

export type RunAgentFn = (cwd: string, request: AgentRunRequest) => Promise<AgentRunResult>;

export interface UsageRecorder {
  readonly records: () => readonly UsageRecord[];
  readonly aroundProbe: (probe: ProbeFn) => ProbeFn;
  readonly aroundAgent: (runAgent: RunAgentFn) => RunAgentFn;
}

/** The role assignment a request runs under when the engine did not name one. */
export const assignmentFor = (config: ResolvedRunnerConfig, request: AgentRunRequest): ResolvedRoleAssignment => {
  if (request.assignment !== undefined) return request.assignment;
  switch (request.mode) {
    case "review":
      return config.roles.review;
    case "fix":
      return config.roles.fix;
    case "pr-writer":
      return config.roles["pr-writer"] ?? config.roles.implement;
    default:
      return config.roles.implement;
  }
};

export const createUsageRecorder = (config: ResolvedRunnerConfig): UsageRecorder => {
  const records: UsageRecord[] = [];

  const record = (
    stage: HarnessInvocationMode,
    assignment: ResolvedRoleAssignment,
    limits: ExecutionLimits,
    run: Pick<AgentRunResult, "lines" | "exitCode" | "timedOut">,
  ): void => {
    let usage: HarnessUsage | undefined;
    try {
      usage = BUILTIN_HARNESS_ADAPTERS[assignment.harness].parseOutput(
        { lines: run.lines, exitCode: run.exitCode, timedOut: run.timedOut },
        {
          harness: assignment.harness,
          mode: stage,
          modelId: assignment.modelId,
          prompt: "",
          credentialMode: assignment.credentialMode,
          env: {},
          limits,
          verifyAnsweringModel: false,
          registry: config.registry,
        },
      ).usage;
    } catch {
      // Unreadable output still counts as an invocation, just one without usage.
    }
    records.push({
      stage,
      harness: assignment.harness,
      modelId: assignment.modelId,
      ...(usage === undefined ? {} : { usage }),
    });
  };

  return {
    records: () => records,
    aroundProbe: (probe) => async (request) => {
      const run = await probe(request);
      record("probe", request.assignment, request.limits, run);
      return run;
    },
    aroundAgent: (runAgent) => async (cwd, request) => {
      const run = await runAgent(cwd, request);
      const assignment = assignmentFor(config, request);
      record(request.mode ?? "implement", assignment, request.limits ?? assignment.limits, run);
      return run;
    },
  };
};
