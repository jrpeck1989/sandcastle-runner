/**
 * Built-in simulated preflight scenarios and deterministic evaluation helpers.
 * Every credential used in a simulation is a dummy placeholder value.
 */
import type { ResolvedRunnerConfig } from "./config-schema.ts";
import type { CredentialMode, ExecutionLimits, HarnessId, Role } from "./harness-registry.ts";
import { DEFAULT_PROBE_LIMITS, type PreflightReport, type PreflightStage } from "./preflight.ts";
import type { ProbeFailure } from "./provider-result.ts";
import type { SimulationBehaviour } from "./simulated-clients.ts";

export const PREFLIGHT_SCENARIOS = [
  "success",
  "missing-access",
  "unavailable-model",
  "malformed-result",
  "timeout",
  "provider-error",
] as const;
export type PreflightScenario = (typeof PREFLIGHT_SCENARIOS)[number];

export type ScenarioExpected =
  | { readonly ready: true }
  | { readonly ready: false; readonly stage: PreflightStage; readonly role: Role; readonly failure: ProbeFailure };

export interface PreflightScenarioPlan {
  readonly name: PreflightScenario;
  readonly description: string;
  readonly withholdAccessFor?: Role;
  readonly behaviours: Readonly<Partial<Record<Role, SimulationBehaviour>>>;
  readonly probeLimits: ExecutionLimits;
  readonly expected: ScenarioExpected;
}

const SCENARIO_PLANS: Readonly<Record<PreflightScenario, PreflightScenarioPlan>> = {
  success: {
    name: "success",
    description: "Every active role's simulated harness answers correctly with isolated credentials.",
    behaviours: {},
    probeLimits: DEFAULT_PROBE_LIMITS,
    expected: { ready: true },
  },
  "missing-access": {
    name: "missing-access",
    description: "The orchestrator holds no credential for the reviewer's harness.",
    withholdAccessFor: "review",
    behaviours: {},
    probeLimits: DEFAULT_PROBE_LIMITS,
    expected: { ready: false, stage: "access", role: "review", failure: "missing-access" },
  },
  "unavailable-model": {
    name: "unavailable-model",
    description: "The implementer's harness reports that its requested model is unavailable.",
    behaviours: { implement: "model-unavailable" },
    probeLimits: DEFAULT_PROBE_LIMITS,
    expected: { ready: false, stage: "probe", role: "implement", failure: "model-unavailable" },
  },
  "malformed-result": {
    name: "malformed-result",
    description: "The implementer's harness emits malformed output that cannot be parsed.",
    behaviours: { implement: "malformed" },
    probeLimits: DEFAULT_PROBE_LIMITS,
    expected: { ready: false, stage: "probe", role: "implement", failure: "malformed-result" },
  },
  timeout: {
    name: "timeout",
    description: "The fixer's harness hangs past its bounded probe timeout.",
    behaviours: { fix: "hang" },
    probeLimits: { ...DEFAULT_PROBE_LIMITS, timeoutMs: 1_500 },
    expected: { ready: false, stage: "probe", role: "fix", failure: "timeout" },
  },
  "provider-error": {
    name: "provider-error",
    description: "The reviewer's harness reports a provider error in JSONL while exiting 0.",
    behaviours: { review: "provider-error" },
    probeLimits: DEFAULT_PROBE_LIMITS,
    expected: { ready: false, stage: "probe", role: "review", failure: "provider-error" },
  },
};

export const parsePreflightScenario = (input: string | undefined): PreflightScenario => {
  const value = (input ?? "success").trim();
  if (value === "") return "success";
  if ((PREFLIGHT_SCENARIOS as readonly string[]).includes(value)) return value as PreflightScenario;
  throw new Error(`Unknown preflight scenario "${value}". Use one of: ${PREFLIGHT_SCENARIOS.join(", ")}.`);
};

export const preflightScenarioPlan = (name: PreflightScenario): PreflightScenarioPlan => SCENARIO_PLANS[name];

/** A fake credential that has the shape its slot requires. */
export const dummyCredentialFor = (harness: HarnessId, mode: CredentialMode): string => {
  const dummy = `dummy-simulated-${harness}-credential`;
  return harness === "antigravity" && mode === "subscription" ? JSON.stringify({ token: { refresh_token: dummy } }) : dummy;
};

/** Builds dummy host credentials for all active roles except any role withheld by the scenario. */
export const simulatedHostEnvForConfig = (
  config: ResolvedRunnerConfig,
  plan: PreflightScenarioPlan,
): Record<string, string> => {
  const assignments = [
    config.roles.implement,
    config.roles.review,
    config.roles.fix,
    ...(config.roles["pr-writer"] !== undefined ? [config.roles["pr-writer"]] : []),
  ];
  const withheldHarness =
    plan.withholdAccessFor === undefined
      ? undefined
      : assignments.find((a) => a.role === plan.withholdAccessFor)?.harness;

  const env: Record<string, string> = {};
  for (const assignment of assignments) {
    if (assignment.harness === withheldHarness) continue;
    const slot = config.registry.harnesses[assignment.harness].credentials[assignment.credentialMode];
    if (slot !== undefined) {
      env[slot.hostEnvVar] = dummyCredentialFor(assignment.harness, assignment.credentialMode);
    }
  }
  return env;
};

export interface ScenarioEvaluation {
  readonly matched: boolean;
  readonly mismatches: readonly string[];
}

export const evaluatePreflightScenario = (
  name: PreflightScenario,
  report: PreflightReport,
): ScenarioEvaluation => {
  const { expected } = SCENARIO_PLANS[name];
  const mismatches: string[] = [];
  if (expected.ready) {
    if (!report.ready) {
      mismatches.push(`Expected every role to pass, but preflight stopped at "${report.stage}".`);
    }
  } else {
    if (report.ready) mismatches.push("Expected preflight refusal, but every role passed.");
    if (report.stage !== expected.stage) {
      mismatches.push(`Expected to stop at "${expected.stage}" but stopped at "${report.stage}".`);
    }
    const role = report.roles.find((r) => r.role === expected.role);
    if (role?.status !== "fail" || role.failure !== expected.failure) {
      mismatches.push(
        `Expected role "${expected.role}" to fail with "${expected.failure}" but got "${role?.failure ?? role?.status ?? "missing"}".`,
      );
    }
  }
  return { matched: mismatches.length === 0, mismatches };
};
