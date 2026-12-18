import { describe, expect, it, vi } from "vitest";
import {
  createSandcastleSandboxRunner,
  toSandcastleProviderOptions,
  type SandcastleSandboxDeps,
} from "../src/adapters/sandcastle-sandbox.ts";
import { getDefaultRegistry } from "../src/core/harness-registry.ts";
import { buildSandboxSpec } from "../src/core/sandbox-policy.ts";
import type { SandboxExecRequest } from "../src/core/sandbox-runner.ts";

const makeSpec = (overrides: Partial<Parameters<typeof buildSandboxSpec>[0]> = {}) => {
  const built = buildSandboxSpec({
    runtime: "docker",
    imageName: "runner:test",
    env: { ANTHROPIC_API_KEY: "test-key" },
    credentialPolicy: { kind: "harness", harness: "claude-code", credentialMode: "api-key" },
    ...overrides,
  });
  if (!built.ok) throw new Error(`Invalid test spec: ${built.problems.join("; ")}`);
  return built.spec;
};

const makeRequest = (overrides: Partial<SandboxExecRequest> = {}): SandboxExecRequest => ({
  repoDir: "/tmp/repo",
  branch: "sandcastle/test-branch",
  spec: makeSpec(),
  agent: {
    kind: "command",
    name: "simulated-claude-code",
    command: "echo ok",
    env: { ANTHROPIC_API_KEY: "test-key" },
  },
  prompt: "hello",
  limits: { setupMs: 5_000, taskMs: 5_000, teardownMs: 5_000 },
  ...overrides,
});

describe("Sandcastle Docker/Podman sandbox runner adapter", () => {
  it("translates hardened Docker and Podman specs including mounts, resources, and egress network", () => {
    const dockerSpec = makeSpec({
      runtime: "docker",
      resources: { memory: "4g", cpus: 2, pidsLimit: 512 },
      mounts: [{ source: "/host/cache", target: "/cache", readOnly: true }],
      egress: { profile: "none", allowedHosts: [] },
    });
    const dockerOpts = toSandcastleProviderOptions(dockerSpec);
    expect(dockerOpts).toMatchObject({
      imageName: "runner:test",
      capDrop: ["ALL"],
      runArgs: ["--security-opt", "no-new-privileges"],
      memory: "4g",
      cpus: 2,
      pidsLimit: 512,
      network: "none",
      mounts: [{ hostPath: "/host/cache", sandboxPath: "/cache", readonly: true }],
    });

    const podmanSpec = makeSpec({
      runtime: "podman",
      egress: { profile: "provider-only", allowedHosts: [] },
      egressNetworkName: "egress-claude",
      podmanUserns: "keep-id",
      selinuxLabel: "z",
    });
    const podmanOpts = toSandcastleProviderOptions(podmanSpec);
    expect(podmanOpts).toMatchObject({
      imageName: "runner:test",
      capDrop: ["ALL"],
      runArgs: ["--security-opt", "no-new-privileges"],
      network: "egress-claude",
      userns: "keep-id",
      selinuxLabel: "z",
    });
  });

  it("wraps setup hooks in POSIX timeout, enforces verified teardown, and deletes the branch cleanly", async () => {
    const createSandboxSpy = vi.fn().mockResolvedValue({
      sandboxId: "ctr-123",
      worktreePath: "/tmp/wt-123",
      branch: "sandcastle/test-branch",
      run: vi.fn().mockImplementation((opts: { logging?: { onAgentStreamEvent?: (e: { type: string; line?: string }) => void } }) => {
        opts.logging?.onAgentStreamEvent?.({ type: "raw", line: '{"type":"result","subtype":"success","result":"ok"}' });
        return Promise.resolve({ completionSignal: undefined });
      }),
      close: vi.fn().mockResolvedValue({ preservedWorktreePath: undefined }),
    });
    const deleteBranch = vi.fn().mockResolvedValue(undefined);

    const deps: SandcastleSandboxDeps = {
      createSandbox: createSandboxSpy,
      containerExists: vi.fn().mockResolvedValue(false),
      forceRemoveContainer: vi.fn().mockResolvedValue(undefined),
      worktreeExists: vi.fn().mockReturnValue(false),
      removeWorktree: vi.fn().mockResolvedValue(undefined),
      pruneWorktrees: vi.fn().mockResolvedValue(undefined),
      deleteBranch,
      readEnvFile: vi.fn().mockReturnValue(undefined),
      now: () => 0,
    };

    const runner = createSandcastleSandboxRunner({ runtime: "docker" }, deps);
    const result = await runner.run(makeRequest({ setupHooks: ["git --version"] }));

    expect(result.outcome).toBe("succeeded");
    expect(result.sandboxFailed).toBe(false);
    expect(result.teardown).toEqual({ status: "clean" });
    expect(result.lines).toEqual(['{"type":"result","subtype":"success","result":"ok"}']);
    expect(deleteBranch).toHaveBeenCalledWith("/tmp/repo", "sandcastle/test-branch");

    const createCall = createSandboxSpy.mock.calls[0]?.[0] as {
      hooks?: { sandbox?: { onSandboxReady?: { command: string }[] } };
    };
    expect(createCall.hooks?.sandbox?.onSandboxReady).toEqual([{ command: "timeout 30 git --version" }]);
  });

  it("deletes orphaned branch when createSandbox fails during setup", async () => {
    const deleteBranch = vi.fn().mockResolvedValue(undefined);
    const runner = createSandcastleSandboxRunner(
      { runtime: "podman" },
      {
        createSandbox: vi.fn().mockRejectedValue(new Error("setup hook failed")),
        containerExists: vi.fn().mockResolvedValue(false),
        forceRemoveContainer: vi.fn().mockResolvedValue(undefined),
        worktreeExists: vi.fn().mockReturnValue(false),
        removeWorktree: vi.fn().mockResolvedValue(undefined),
        pruneWorktrees: vi.fn().mockResolvedValue(undefined),
        deleteBranch,
        readEnvFile: vi.fn().mockReturnValue(undefined),
        now: () => 0,
      },
    );

    const result = await runner.run(makeRequest({ spec: makeSpec({ runtime: "podman" }) }));
    expect(result.outcome).toBe("setup-failed");
    expect(result.sandboxFailed).toBe(true);
    expect(deleteBranch).toHaveBeenCalledWith("/tmp/repo", "sandcastle/test-branch");
  });

  it("triggers forceCleanup fallback when sandbox.close leaves container or dirty worktree behind and marks sandboxFailed", async () => {
    const closeSpy = vi.fn().mockResolvedValue({ preservedWorktreePath: "/tmp/wt-dirty" });
    const forceRemoveContainer = vi.fn().mockResolvedValue(undefined);
    const removeWorktree = vi.fn().mockResolvedValue(undefined);
    const pruneWorktrees = vi.fn().mockResolvedValue(undefined);
    const deleteBranch = vi.fn().mockResolvedValue(undefined);
    const containerExists = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const worktreeExists = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);

    const runner = createSandcastleSandboxRunner(
      { runtime: "podman" },
      {
        createSandbox: vi.fn().mockResolvedValue({
          sandboxId: "ctr-leftover",
          worktreePath: "/tmp/wt-dirty",
          branch: "sandcastle/test-branch",
          run: vi.fn().mockResolvedValue({ completionSignal: undefined }),
          close: closeSpy,
        }),
        containerExists,
        forceRemoveContainer,
        worktreeExists,
        removeWorktree,
        pruneWorktrees,
        deleteBranch,
        readEnvFile: vi.fn().mockReturnValue(undefined),
        now: () => 0,
      },
    );

    const result = await runner.run(makeRequest({ spec: makeSpec({ runtime: "podman" }) }));

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(result.sandboxFailed).toBe(true);
    expect(result.teardown).toEqual({
      status: "failed",
      error: expect.stringContaining("sandbox container is still present") as string,
      fallbackCleanup: "clean",
    });
    expect(forceRemoveContainer).toHaveBeenCalledWith("podman", "ctr-leftover");
    expect(removeWorktree).toHaveBeenCalledWith("/tmp/repo", "/tmp/wt-dirty");
    expect(pruneWorktrees).toHaveBeenCalledWith("/tmp/repo");
    expect(deleteBranch).toHaveBeenCalledWith("/tmp/repo", "sandcastle/test-branch");
  });

  it("refuses to start a sandbox when .sandcastle/.env contains forbidden keys or agent env leaks secrets", async () => {
    const createSandbox = vi.fn();
    const runner = createSandcastleSandboxRunner(
      { runtime: "docker" },
      {
        createSandbox,
        containerExists: vi.fn().mockResolvedValue(false),
        forceRemoveContainer: vi.fn().mockResolvedValue(undefined),
        worktreeExists: vi.fn().mockReturnValue(false),
        removeWorktree: vi.fn().mockResolvedValue(undefined),
        pruneWorktrees: vi.fn().mockResolvedValue(undefined),
        deleteBranch: vi.fn().mockResolvedValue(undefined),
        readEnvFile: vi.fn().mockReturnValue("GH_TOKEN=\n"),
        now: () => 0,
      },
    );

    const envFileFailure = await runner.run(makeRequest());
    expect(envFileFailure.outcome).toBe("setup-failed");
    expect(envFileFailure.sandboxFailed).toBe(true);
    expect(envFileFailure.error).toContain("GH_TOKEN");
    expect(createSandbox).not.toHaveBeenCalled();

    const cleanEnvRunner = createSandcastleSandboxRunner(
      { runtime: "docker" },
      {
        createSandbox,
        containerExists: vi.fn().mockResolvedValue(false),
        forceRemoveContainer: vi.fn().mockResolvedValue(undefined),
        worktreeExists: vi.fn().mockReturnValue(false),
        removeWorktree: vi.fn().mockResolvedValue(undefined),
        pruneWorktrees: vi.fn().mockResolvedValue(undefined),
        deleteBranch: vi.fn().mockResolvedValue(undefined),
        readEnvFile: vi.fn().mockReturnValue(undefined),
        now: () => 0,
      },
    );

    const leakedAgentEnv = await cleanEnvRunner.run(
      makeRequest({
        agent: {
          kind: "command",
          name: "bad",
          command: "echo hi",
          env: { ANTHROPIC_API_KEY: "ok", GITHUB_TOKEN: "" },
        },
      }),
    );
    expect(leakedAgentEnv.outcome).toBe("setup-failed");
    expect(leakedAgentEnv.error).toContain("GITHUB_TOKEN");
    expect(createSandbox).not.toHaveBeenCalled();
  });

  it("refuses a custom registry credential listed in .sandcastle/.env (STD-12)", async () => {
    const base = getDefaultRegistry();
    const registry = {
      ...base,
      harnesses: {
        ...base.harnesses,
        opencode: {
          ...base.harnesses.opencode,
          credentials: { "api-key": { hostEnvVar: "MY_CUSTOM_PROVIDER_VAR", containerEnvVar: "MY_CUSTOM_CONTAINER_VAR" } },
        },
      },
    };
    const createSandbox = vi.fn();
    const runner = createSandcastleSandboxRunner(
      { runtime: "docker", registry },
      {
        createSandbox,
        containerExists: vi.fn().mockResolvedValue(false),
        forceRemoveContainer: vi.fn().mockResolvedValue(undefined),
        worktreeExists: vi.fn().mockReturnValue(false),
        removeWorktree: vi.fn().mockResolvedValue(undefined),
        pruneWorktrees: vi.fn().mockResolvedValue(undefined),
        deleteBranch: vi.fn().mockResolvedValue(undefined),
        readEnvFile: vi.fn().mockReturnValue("MY_CUSTOM_PROVIDER_VAR=\n"),
        now: () => 0,
      },
    );
    const result = await runner.run(makeRequest());
    expect(result.outcome).toBe("setup-failed");
    expect(result.error).toContain("MY_CUSTOM_PROVIDER_VAR");
    expect(createSandbox).not.toHaveBeenCalled();
  });
});
