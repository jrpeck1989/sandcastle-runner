import { describe, expect, it } from "vitest";
import { agentRunner } from "../src/adapters/local-profile.ts";
import { parseRunnerConfig, type ContainerMount } from "../src/core/config-schema.ts";
import type { ReadOnlyMount } from "../src/core/git-workspace-port.ts";
import type { SandboxExecRequest, SandboxExecResult, SandboxRunner } from "../src/core/sandbox-runner.ts";

const opencodeConfig = (mounts: readonly ContainerMount[] = []) => {
  const parsed = parseRunnerConfig({
    schemaVersion: 1,
    prCopyMode: "deterministic",
    container: { mounts },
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

  describe("read-only mounts of one run", () => {
    const NODE_MODULES = "/home/agent/workspace/node_modules";
    const cache: ContainerMount = { source: "/cache/tool", target: "/opt/cache", readOnly: false };

    const mountsOf = async (configured: readonly ContainerMount[], readOnlyMounts?: readonly ReadOnlyMount[]) => {
      const requests: SandboxExecRequest[] = [];
      const runner: SandboxRunner = {
        runtime: "docker",
        run: (request) => {
          requests.push(request);
          return Promise.resolve({ lines: [], exitCode: 0, timedOut: false, sandboxFailed: false } as unknown as SandboxExecResult);
        },
      };
      const result = await agentRunner(opencodeConfig(configured), runner)("/tmp/clone", {
        prompt: "do it",
        mode: "implement",
        env: { OPENROUTER_API_KEY: "dummy-openrouter-key" },
        ...(readOnlyMounts === undefined ? {} : { readOnlyMounts }),
      });
      expect(result.error).toBeUndefined();
      expect(requests).toHaveLength(1);
      return requests[0]?.spec.mounts;
    };

    it("changes nothing when the run asks for none", async () => {
      expect(await mountsOf([cache])).toEqual([cache]);
    });

    it("adds them after the configured mounts and forces them read-only", async () => {
      const writable = { source: "/deps/node_modules", target: NODE_MODULES, readOnly: false };
      expect(await mountsOf([cache], [writable])).toEqual([
        cache,
        { source: "/deps/node_modules", target: NODE_MODULES, readOnly: true },
      ]);
    });

    it.each([NODE_MODULES, `${NODE_MODULES}/`, `${NODE_MODULES}/.cache`])(
      "keeps the configured mount at %s, because the container could not start with both",
      async (target) => {
        const configured: ContainerMount = { source: "/own/deps", target, readOnly: true };
        expect(await mountsOf([configured], [{ source: "/deps/node_modules", target: NODE_MODULES }])).toEqual([configured]);
      },
    );
  });
});
