import { describe, expect, it } from "vitest";
import { createContainerSandboxRunner, DEFAULT_IMAGE_PULL_MS, ensureContainerImage } from "../src/adapters/agent-container.ts";
import type { ContainerExecCall, ContainerExecFn } from "../src/adapters/check-container.ts";
import { buildSandboxSpec, type BuildSandboxSpecInput } from "../src/core/sandbox-policy.ts";
import type { SandboxExecRequest } from "../src/core/sandbox-runner.ts";

const KEY = "dummy-anthropic-key-0001";

const requestWith = (
  overrides: Partial<BuildSandboxSpecInput> = {},
  request: Partial<SandboxExecRequest> = {},
): SandboxExecRequest => {
  const built = buildSandboxSpec({
    imageName: "sandbox:test",
    env: { ANTHROPIC_API_KEY: KEY },
    credentialPolicy: { kind: "harness", harness: "claude-code", credentialMode: "api-key" },
    ...overrides,
  });
  if (!built.ok) throw new Error(built.problems.join("; "));
  return {
    repoDir: "/work/clone",
    branch: "factory/issue-7",
    spec: built.spec,
    agent: { kind: "command", name: "agent", command: "run-agent --print", env: { ANTHROPIC_API_KEY: KEY } },
    prompt: "the prompt",
    limits: { setupMs: 1_000, taskMs: 5_000, teardownMs: 1_000 },
    ...request,
  };
};

const runtimeThat = (answer: (call: ContainerExecCall) => Partial<Awaited<ReturnType<ContainerExecFn>>>) => {
  const calls: ContainerExecCall[] = [];
  const exec: ContainerExecFn = (call) => {
    calls.push(call);
    return Promise.resolve({ lines: [], exitCode: 0, timedOut: false, ...answer(call) });
  };
  return { calls, exec };
};

const flagValues = (args: readonly string[], flag: string): string[] =>
  args.flatMap((arg, index) => (arg === flag ? [args[index + 1] ?? ""] : []));

describe("running an agent directly on its disposable clone", () => {
  it("mounts the clone itself and the configured mounts, read-only unless asked otherwise", async () => {
    const { calls, exec } = runtimeThat(() => ({ lines: ["hello"] }));
    const runner = createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: { PATH: "/bin" } });
    const result = await runner.run(
      requestWith({
        mounts: [
          { source: "/cache/deps", target: "/deps", readOnly: true },
          { source: "/cache/scratch", target: "/scratch", readOnly: false },
        ],
      }),
    );

    expect(result).toMatchObject({ outcome: "succeeded", lines: ["hello"], exitCode: 0, sandboxFailed: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe("docker");
    expect(calls[0]?.stdin).toBe("the prompt");
    expect(flagValues(calls[0]?.args ?? [], "-v")).toEqual([
      "/work/clone:/home/agent/workspace",
      "/cache/deps:/deps:ro",
      "/cache/scratch:/scratch",
    ]);
  });

  it("allows a read-only mount inside the workspace, such as node_modules, after the workspace itself", async () => {
    const { calls, exec } = runtimeThat(() => ({}));
    const result = await createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: {} }).run(
      requestWith({ mounts: [{ source: "/deps/node_modules", target: "/home/agent/workspace/node_modules", readOnly: true }] }),
    );
    expect(result.sandboxFailed).toBe(false);
    expect(flagValues(calls[0]?.args ?? [], "-v")).toEqual([
      "/work/clone:/home/agent/workspace",
      "/deps/node_modules:/home/agent/workspace/node_modules:ro",
    ]);
  });

  it.each([
    "/home/agent/workspace",
    "/home/agent/workspace/",
    "/home/agent/workspace/.",
    "/home/agent//workspace",
    "//home/agent/workspace",
    "/home/agent",
    "/home",
    "/",
  ])("refuses a mount at %s, which would cover the workspace", async (target) => {
    const { calls, exec } = runtimeThat(() => ({}));
    const result = await createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: {} }).run(
      requestWith({ mounts: [{ source: "/elsewhere", target, readOnly: true }] }),
    );
    expect(calls).toEqual([]);
    expect(result.sandboxFailed).toBe(true);
    expect(result.error).toContain("would cover the repository");
  });

  it("drops privileges and keeps the credential out of the visible command line", async () => {
    const { calls, exec } = runtimeThat(() => ({}));
    const runner = createContainerSandboxRunner({
      runtime: "docker",
      exec,
      hostEnv: { PATH: "/bin", GITHUB_TOKEN: "dummy-github-token", ANTHROPIC_API_KEY: "dummy-other-account" },
    });
    await runner.run(requestWith());

    const args = calls[0]?.args ?? [];
    expect(flagValues(args, "--cap-drop")).toEqual(["ALL"]);
    expect(flagValues(args, "--security-opt")).toEqual(["no-new-privileges"]);
    expect(flagValues(args, "--memory")).toEqual(["4g"]);
    expect(flagValues(args, "--pids-limit")).toEqual(["512"]);
    expect(flagValues(args, "-e")).toEqual(["ANTHROPIC_API_KEY"]);
    expect(args.join(" ")).not.toContain(KEY);
    expect(calls[0]?.env).toEqual({ PATH: "/bin", ANTHROPIC_API_KEY: KEY });
  });

  it("replaces the image's own start command, which only sleeps", async () => {
    const { calls, exec } = runtimeThat(() => ({}));
    await createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: {} }).run(requestWith());
    const args = calls[0]?.args ?? [];
    expect(args.slice(args.indexOf("--entrypoint"), -1)).toEqual(["--entrypoint", "sh", "sandbox:test", "-c"]);
    expect(args.at(-1)).toContain("run-agent --print");
  });

  it("uses rootless user mapping and a private SELinux label on Podman", async () => {
    const { calls, exec } = runtimeThat(() => ({}));
    const runner = createContainerSandboxRunner({ runtime: "podman", exec, hostEnv: {}, user: "1000:1000" });
    await runner.run(requestWith({ runtime: "podman" }));
    expect(calls[0]?.command).toBe("podman");
    expect(calls[0]?.args).toContain("--userns=keep-id");
    expect(flagValues(calls[0]?.args ?? [], "--user")).toEqual(["1000:1000"]);
    expect(flagValues(calls[0]?.args ?? [], "-v")).toEqual(["/work/clone:/home/agent/workspace:z"]);
  });

  it.each([
    ["none", "none"],
    ["unrestricted", undefined],
  ] as const)("applies the %s egress profile", async (profile, network) => {
    const { calls, exec } = runtimeThat(() => ({}));
    await createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: {} }).run(
      requestWith({ egress: { profile, allowedHosts: [] } }),
    );
    expect(flagValues(calls[0]?.args ?? [], "--network")).toEqual(network === undefined ? [] : [network]);
  });

  it("removes the container by name after a timeout and reports the run as timed out", async () => {
    const { calls, exec } = runtimeThat((call) =>
      call.args[0] === "run" ? { lines: ["partial"], exitCode: undefined, timedOut: true } : { exitCode: 0 },
    );
    const result = await createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: {} }).run(requestWith());
    const name = flagValues(calls[0]?.args ?? [], "--name")[0];
    expect(calls[1]?.args).toEqual(["rm", "-f", name]);
    expect(result).toMatchObject({ outcome: "timed-out", timedOut: true, lines: ["partial"], sandboxFailed: false });
  });

  it("fails closed when a timed-out container cannot be removed", async () => {
    const { exec } = runtimeThat((call) => {
      if (call.args[0] === "run") return { exitCode: undefined, timedOut: true };
      if (call.args[0] === "rm") return { exitCode: 1, lines: ["permission denied"] };
      return { exitCode: 0 };
    });
    const result = await createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: {} }).run(requestWith());
    expect(result.sandboxFailed).toBe(true);
    expect(result.teardown.status).toBe("failed");
  });

  it("reports a container that never started as a sandbox failure, not as the agent's answer", async () => {
    const { exec } = runtimeThat(() => ({ exitCode: 125, lines: ["docker: no such image"] }));
    const result = await createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: {} }).run(requestWith());
    expect(result).toMatchObject({ outcome: "setup-failed", sandboxFailed: true });
    expect(result.error).toContain("no such image");
  });

  it("refuses to start when the agent would see another harness's credential", async () => {
    const { calls, exec } = runtimeThat(() => ({}));
    const result = await createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: {} }).run(
      requestWith({}, {
        agent: { kind: "command", name: "agent", command: "true", env: { GITHUB_TOKEN: "dummy-github-token" } },
      }),
    );
    expect(calls).toEqual([]);
    expect(result.sandboxFailed).toBe(true);
    expect(result.error).toContain("GITHUB_TOKEN");
  });

  it("builds a live probe's command with the harness adapter", async () => {
    const { calls, exec } = runtimeThat(() => ({}));
    await createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: {} }).run(
      requestWith({}, {
        setupHooks: ["git --version"],
        agent: {
          kind: "harness",
          harness: "claude-code",
          modelId: "claude-opus-5-5",
          mode: "probe",
          limits: { timeoutMs: 5_000, maxTurns: 1, maxBudgetUsd: 0.5 },
          env: { ANTHROPIC_API_KEY: KEY },
        },
      }),
    );
    const script = calls[0]?.args.at(-1) ?? "";
    expect(script).toContain("claude-opus-5-5");
    expect(script.indexOf("git --version")).toBeLessThan(script.indexOf("claude-opus-5-5"));
  });

  it("propagates prepared.env (OPENCODE_CONFIG_CONTENT and OPENCODE_DISABLE_AUTOUPDATE) for opencode modes (STD-1/SPEC-4)", async () => {
    for (const [mode, expectedPermission] of [
      ["probe", "deny"],
      ["review", "deny"],
      ["work", "allow"],
    ] as const) {
      const { calls, exec } = runtimeThat(() => ({}));
      const runner = createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: {} });
      const result = await runner.run(
        requestWith(
          {
            env: { OPENROUTER_API_KEY: "dummy-openrouter-key" },
            credentialPolicy: { kind: "harness", harness: "opencode", credentialMode: "api-key" },
          },
          {
            agent: {
              kind: "harness",
              harness: "opencode",
              modelId: "openrouter/deepseek/deepseek-v4.1-flash-1017",
              mode,
              limits: { timeoutMs: 5_000, maxTurns: 1, maxBudgetUsd: 0.5 },
              env: { OPENROUTER_API_KEY: "dummy-openrouter-key" },
            },
          },
        ),
      );
      expect(result.sandboxFailed).toBe(false);
      expect(calls).toHaveLength(1);
      const env = calls[0]?.env ?? {};
      expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe("1");
      expect(env.OPENCODE_CONFIG_CONTENT).toBeDefined();
      const parsed = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}") as {
        permission?: Record<string, string>;
        provider?: { openrouter?: { models?: Record<string, unknown> } };
      };
      expect(parsed.permission?.["*"]).toBe(expectedPermission);
      expect(parsed.provider?.openrouter?.models).toHaveProperty("deepseek/deepseek-v4.1-flash-1017");
      expect(flagValues(calls[0]?.args ?? [], "-e")).toContain("OPENCODE_CONFIG_CONTENT");
      expect(flagValues(calls[0]?.args ?? [], "-e")).toContain("OPENCODE_DISABLE_AUTOUPDATE");
    }
  });

  it("infers subscription credentialMode from container env when policy.credentialMode is omitted (STD-1)", async () => {
    const { calls, exec } = runtimeThat(() => ({}));
    const runner = createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: {} });
    const result = await runner.run(
      requestWith(
        {
          env: { CLAUDE_CODE_OAUTH_TOKEN: "dummy-oauth-token" },
          credentialPolicy: { kind: "harness", harness: "claude-code" },
        },
        {
          agent: {
            kind: "harness",
            harness: "claude-code",
            modelId: "claude-opus-5-5",
            mode: "probe",
            limits: { timeoutMs: 5_000, maxTurns: 1, maxBudgetUsd: 0.5 },
            env: { CLAUDE_CODE_OAUTH_TOKEN: "dummy-oauth-token" },
          },
        },
      ),
    );
    expect(result.sandboxFailed).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("dummy-oauth-token");
  });

  it("streams lines via onLine during execution without duplicating them on exit", async () => {
    const received: string[] = [];
    const exec: ContainerExecFn = (call) => {
      call.onLine?.("line-1");
      call.onLine?.("line-2");
      return Promise.resolve({ lines: ["line-1", "line-2"], exitCode: 0, timedOut: false });
    };
    const runner = createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: {} });
    const result = await runner.run(
      requestWith({}, {
        onLine: (line) => {
          received.push(line);
        },
      }),
    );
    expect(result.outcome).toBe("succeeded");
    expect(received).toEqual(["line-1", "line-2"]);
  });

  it("clamps --cpus to host availableCpus so containers never exceed the runner CPU count", async () => {
    const { calls, exec } = runtimeThat(() => ({}));
    const runner = createContainerSandboxRunner({ runtime: "docker", exec, hostEnv: {}, availableCpus: 2 });
    const result = await runner.run(requestWith({ resources: { memory: "4g", cpus: 4, pidsLimit: 512 } }));
    expect(result.outcome).toBe("succeeded");
    expect(flagValues(calls[0]?.args ?? [], "--cpus")).toEqual(["2"]);
  });
});

describe("pre-pulling container.image before preflight (ensureContainerImage)", () => {
  it("skips pulling when the image is already present locally (offline/prebuilt safe)", async () => {
    const { calls, exec } = runtimeThat(() => ({ exitCode: 0 }));
    const res = await ensureContainerImage({
      runtime: "docker",
      image: "sandcastle-runner:local",
      exec,
      hostEnv: { PATH: "/usr/bin", SANDCASTLE_CLAUDE_API_KEY: "dummy-secret-key" },
    });

    expect(res).toMatchObject({ ok: true, status: "present" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["image", "inspect", "sandcastle-runner:local"]);
    expect(calls[0]?.env).toEqual({ PATH: "/usr/bin" });
  });

  it("pulls missing images using the 5-minute setupMs budget and streams pull progress lines", async () => {
    const streamed: string[] = [];
    const calls: ContainerExecCall[] = [];
    const exec: ContainerExecFn = (call) => {
      calls.push(call);
      if (call.args[0] === "image" && call.args[1] === "inspect") {
        return Promise.resolve({ lines: ["Error: No such image"], exitCode: 1, timedOut: false });
      }
      call.onLine?.("Pulling from ghcr.io/example/sandbox");
      call.onLine?.("Status: Downloaded newer image");
      return Promise.resolve({
        lines: ["Pulling from ghcr.io/example/sandbox", "Status: Downloaded newer image"],
        exitCode: 0,
        timedOut: false,
      });
    };

    const res = await ensureContainerImage({
      runtime: "podman",
      image: "ghcr.io/example/sandbox@sha256:abc",
      exec,
      hostEnv: { PATH: "/usr/bin", GITHUB_TOKEN: "dummy-gh-token" },
      onLine: (line) => streamed.push(line),
    });

    expect(res).toMatchObject({ ok: true, status: "pulled" });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.command).toBe("podman");
    expect(calls[1]?.command).toBe("podman");
    expect(calls[1]?.args).toEqual(["pull", "ghcr.io/example/sandbox@sha256:abc"]);
    expect(calls[1]?.timeoutMs).toBe(DEFAULT_IMAGE_PULL_MS);
    expect(calls[1]?.env).toEqual({ PATH: "/usr/bin" });
    expect(streamed).toEqual(["Pulling from ghcr.io/example/sandbox", "Status: Downloaded newer image"]);
  });

  it("surfaces a clear timeout diagnostic when pulling exceeds the pull budget", async () => {
    const { exec } = runtimeThat((call) =>
      call.args[0] === "pull"
        ? { lines: ["Downloading layer 1/5"], exitCode: undefined, timedOut: true }
        : { exitCode: 1 },
    );

    const res = await ensureContainerImage({
      runtime: "docker",
      image: "ghcr.io/example/huge:1.0",
      exec,
      hostEnv: {},
      pullTimeoutMs: 120_000,
    });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.timedOut).toBe(true);
    expect(res.reason).toContain("Timed out after 120s pulling container image");
    expect(res.reason).toContain("ghcr.io/example/huge:1.0");
  });

  it("surfaces a clear failure diagnostic when docker/podman pull fails", async () => {
    const { exec } = runtimeThat((call) =>
      call.args[0] === "pull"
        ? { lines: ["Error response from daemon: pull access denied"], exitCode: 1, timedOut: false }
        : { exitCode: 1 },
    );

    const res = await ensureContainerImage({
      runtime: "docker",
      image: "ghcr.io/example/private:1.0",
      exec,
      hostEnv: {},
    });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.timedOut).toBe(false);
    expect(res.reason).toContain("Failed to pull container image");
    expect(res.reason).toContain("pull access denied");
  });
});
