import { describe, expect, it } from "vitest";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import { getDefaultRegistry } from "../src/core/harness-registry.ts";
import {
  buildSandboxSpec,
  CONTAINER_CAP_DROP,
  CONTAINER_SECURITY_RUN_ARGS,
  resolveEgressPolicy,
  sandboxRunTimeouts,
  wrapHookCommand,
} from "../src/core/sandbox-policy.ts";
import { teardownLeftovers } from "../src/core/teardown.ts";

describe("sandbox policy and hardening", () => {
  const registry = getDefaultRegistry();

  it("builds a hardened spec with cap-drop ALL, no-new-privileges, engineering defaults, mounts, and provider-only egress", () => {
    const parsed = parseRunnerConfig({
      schemaVersion: 1,
      container: {
        runtime: "podman",
        image: "ghcr.io/example/runner:1.0",
        resources: { memory: "6g", cpus: 4, pidsLimit: 1024 },
        mounts: [{ source: "/opt/cache", target: "/cache", readOnly: true }],
        egress: { profile: "provider-only" },
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const built = buildSandboxSpec({
      config: parsed.config,
      role: "implement",
      env: { ANTHROPIC_API_KEY: "test-key" },
      credentialPolicy: { kind: "harness", harness: "claude-code", credentialMode: "api-key" },
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;

    expect(built.spec.runtime).toBe("podman");
    expect(built.spec.imageName).toBe("ghcr.io/example/runner:1.0");
    expect(built.spec.capDrop).toEqual(CONTAINER_CAP_DROP);
    expect(built.spec.runArgs).toEqual([...CONTAINER_SECURITY_RUN_ARGS]);
    expect(built.spec.resources).toEqual({ memory: "6g", cpus: 4, pidsLimit: 1024 });
    expect(built.spec.mounts).toEqual([{ source: "/opt/cache", target: "/cache", readOnly: true }]);
    expect(built.spec.egress).toEqual({
      profile: "provider-only",
      networkMode: "restricted",
      allowedHosts: ["api.anthropic.com"],
    });
  });

  it("resolves egress profiles across none, provider-only, custom, and unrestricted", () => {
    expect(resolveEgressPolicy({ profile: "none", allowedHosts: [] }, "claude-code", registry)).toEqual({
      profile: "none",
      networkMode: "none",
      allowedHosts: [],
    });

    expect(resolveEgressPolicy({ profile: "provider-only", allowedHosts: ["proxy.internal"] }, "opencode", registry)).toEqual({
      profile: "provider-only",
      networkMode: "restricted",
      allowedHosts: ["openrouter.ai", "proxy.internal"],
    });

    expect(resolveEgressPolicy({ profile: "custom", allowedHosts: ["api.example.com"] }, "codex", registry, "egress-net")).toEqual({
      profile: "custom",
      networkMode: "restricted",
      allowedHosts: ["api.example.com"],
      networkName: "egress-net",
    });

    expect(resolveEgressPolicy({ profile: "unrestricted", allowedHosts: [] }, "claude-code", registry)).toEqual({
      profile: "unrestricted",
      networkMode: "default",
      allowedHosts: [],
    });
  });

  it("allows only the hosts of the active Antigravity credential mode", () => {
    const hostsFor = (env: Record<string, string>, credentialMode?: "api-key" | "subscription") => {
      const built = buildSandboxSpec({
        env,
        credentialPolicy: { kind: "harness", harness: "antigravity", ...(credentialMode === undefined ? {} : { credentialMode }) },
      });
      if (!built.ok) throw new Error(built.problems.join(" "));
      return built.spec.egress.allowedHosts;
    };
    const subscriptionHosts = ["oauth2.googleapis.com", "www.googleapis.com", "daily-cloudcode-pa.googleapis.com"];
    expect(hostsFor({ GEMINI_API_KEY: "key" }, "api-key")).toEqual(["generativelanguage.googleapis.com"]);
    expect(hostsFor({ ANTIGRAVITY_OAUTH_TOKEN: "sign-in" }, "subscription")).toEqual(subscriptionHosts);
    // Without an explicit mode, the credential that is present decides.
    expect(hostsFor({ ANTIGRAVITY_OAUTH_TOKEN: "sign-in" })).toEqual(subscriptionHosts);
  });

  it("rejects privilege-weakening runArgs, forbidden mounts, and leaked credentials", () => {
    const built = buildSandboxSpec({
      runtime: "docker",
      imageName: "runner:local",
      env: { ANTHROPIC_API_KEY: "valid", GH_TOKEN: "" },
      credentialPolicy: { kind: "harness", harness: "claude-code", credentialMode: "api-key" },
      extraRunArgs: ["--privileged", "--cap-add=NET_ADMIN"],
      mounts: [{ source: "/var/run/docker.sock", target: "/var/run/docker.sock", readOnly: true }],
    });

    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.problems.some((p) => p.includes("--privileged"))).toBe(true);
      expect(built.problems.some((p) => p.includes("--cap-add"))).toBe(true);
      expect(built.problems.some((p) => p.includes("docker.sock"))).toBe(true);
      expect(built.problems.some((p) => p.includes("GH_TOKEN"))).toBe(true);
    }
  });

  it("blocks two-argument --security-opt weakenings and mount/device/env flags in extraRunArgs (STD-8)", () => {
    const cases: readonly (readonly string[])[] = [
      ["--security-opt", "seccomp=unconfined"],
      ["--security-opt", "apparmor=unconfined"],
      ["--security-opt", "no-new-privileges=false"],
      ["--security-opt", "no-new-privileges:false"],
      ["--security-opt=no-new-privileges=false"],
      ["--security-opt=no-new-privileges:false"],
      ["-v", "/etc:/host-etc"],
      ["-v/etc:/host-etc"],
      ["--volume", "/etc:/host-etc"],
      ["--volume=/etc:/host-etc"],
      ["--mount", "type=bind,src=/etc,dst=/host-etc"],
      ["--device", "/dev/sda"],
      ["-e", "GH_TOKEN=secret"],
      ["--env", "GH_TOKEN=secret"],
      ["--env-file", ".env"],
      ["-dv", "/etc:/host-etc"],
      ["-eGH_TOKEN=secret"],
      ["--volumes-from", "other"],
    ];

    for (const extraRunArgs of cases) {
      const built = buildSandboxSpec({
        runtime: "docker",
        imageName: "runner:local",
        env: { ANTHROPIC_API_KEY: "valid" },
        credentialPolicy: { kind: "harness", harness: "claude-code", credentialMode: "api-key" },
        extraRunArgs,
      });
      expect(built.ok, `extraRunArgs ${JSON.stringify(extraRunArgs)} should be rejected`).toBe(false);
    }

    const harmless = buildSandboxSpec({
      runtime: "docker",
      imageName: "runner:local",
      env: { ANTHROPIC_API_KEY: "valid" },
      credentialPolicy: { kind: "harness", harness: "claude-code", credentialMode: "api-key" },
      extraRunArgs: ["--security-opt", "label=type:container_t", "-w", "/workspace", "--tmpfs", "/scratch"],
    });
    expect(harmless.ok).toBe(true);
  });

  it("supports secret-free containers with zero network egress and rejects any secret-like env", () => {
    const clean = buildSandboxSpec({
      runtime: "docker",
      imageName: "verify:local",
      egress: { profile: "none", allowedHosts: [] },
      env: { CI: "true", NODE_ENV: "test" },
      credentialPolicy: { kind: "secret-free" },
    });
    expect(clean.ok).toBe(true);
    if (clean.ok) {
      expect(clean.spec.egress.networkMode).toBe("none");
    }

    const dirty = buildSandboxSpec({
      runtime: "docker",
      imageName: "verify:local",
      env: { ANTHROPIC_API_KEY: "should-never-enter-verify" },
      credentialPolicy: { kind: "secret-free" },
    });
    expect(dirty.ok).toBe(false);
  });

  it("wraps hook commands with POSIX timeout and positions Sandcastle idle timeout past taskMs", () => {
    expect(wrapHookCommand("git --version")).toBe("timeout 30 git --version");
    expect(wrapHookCommand("npm ci", 45)).toBe("timeout 45 npm ci");
    expect(sandboxRunTimeouts({ taskMs: 15_500 })).toEqual({
      idleTimeoutSeconds: 46,
      completionTimeoutSeconds: 10,
    });
  });

  it("reports container and worktree leftovers after teardown", () => {
    expect(teardownLeftovers({ containerExists: false, worktreeExists: false, preservedWorktreePath: undefined })).toEqual([]);
    expect(
      teardownLeftovers({ containerExists: true, worktreeExists: true, preservedWorktreePath: "/tmp/wt" }),
    ).toEqual([
      "the sandbox container is still present",
      "the worktree was preserved because it had uncommitted changes",
    ]);
    expect(
      teardownLeftovers({ containerExists: false, worktreeExists: true, preservedWorktreePath: undefined }),
    ).toEqual(["the worktree is still on disk"]);
  });
});
