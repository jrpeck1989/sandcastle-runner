import { describe, expect, it } from "vitest";
import { agentRunner } from "../src/adapters/local-profile.ts";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import type { SandboxExecRequest, SandboxExecResult, SandboxRunner } from "../src/core/sandbox-runner.ts";

const opencodeConfig = () => {
  const parsed = parseRunnerConfig({
    schemaVersion: 1,
    prCopyMode: "deterministic",
    registry: {
      models: {
        "openrouter-deepseek-verified": {
          label: "DeepSeek V4.1",
          harness: "opencode",
          modelId: "openrouter/deepseek/deepseek-v4.1-flash-1017",
          verified: true,
          allowedRoles: ["implement", "fix"],
        },
      },
    },
    roles: {
      implement: { preset: "openrouter-deepseek-verified", credentialMode: "api-key" },
      fix: { preset: "openrouter-deepseek-verified", credentialMode: "api-key" },
    },
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.config;
};

describe("local profile agent runner", () => {
  it("hands the harness adapter's own env (OpenCode config and permissions) to the container (STD-1/SPEC-4)", async () => {
    const requests: SandboxExecRequest[] = [];
    const runner: SandboxRunner = {
      runtime: "docker",
      run: (request) => {
        requests.push(request);
        return Promise.resolve({ lines: [], exitCode: 0, timedOut: false, sandboxFailed: false } as unknown as SandboxExecResult);
      },
    };
    const run = agentRunner(opencodeConfig(), runner);
    await run("/tmp/clone", { prompt: "do it", mode: "implement", env: { OPENROUTER_API_KEY: "dummy-openrouter-key" } });

    expect(requests).toHaveLength(1);
    const agent = requests[0]?.agent;
    if (agent?.kind !== "command") throw new Error("expected a prepared command");
    expect(agent.env.OPENROUTER_API_KEY).toBe("dummy-openrouter-key");
    expect(agent.env.OPENCODE_DISABLE_AUTOUPDATE).toBe("1");
    const runtimeConfig = JSON.parse(agent.env.OPENCODE_CONFIG_CONTENT ?? "{}") as { permission?: Record<string, string> };
    expect(runtimeConfig.permission?.["*"]).toBe("allow");
  });
});
