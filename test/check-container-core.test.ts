import { describe, expect, it } from "vitest";
import {
  buildCheckContainerArgs,
  containerCliEnvironment,
  validateCheckContainerEnv,
  type CheckContainerSpec,
} from "../src/core/check-container.ts";

const baseSpec = (overrides: Partial<CheckContainerSpec> = {}): CheckContainerSpec => ({
  runtime: "docker",
  image: "node:24-bookworm-slim",
  workspaceHostDir: "/tmp/check-copy/tree",
  command: "npm run check",
  timeoutMs: 60_000,
  containerName: "sandcastle-check-abc123",
  ...overrides,
});

describe("validateCheckContainerEnv", () => {
  it("accepts non-secret environment variables", () => {
    expect(validateCheckContainerEnv({ CI: "true", NODE_ENV: "test", TZ: "UTC" })).toEqual({ ok: true });
  });

  it("refuses model credentials, GitHub tokens, and secret-like names even when empty", () => {
    const result = validateCheckContainerEnv({
      CI: "true",
      ANTHROPIC_API_KEY: "",
      CLAUDE_CODE_OAUTH_TOKEN: "val",
      GITHUB_TOKEN: "",
      GH_TOKEN: "",
      GEMINI_API_KEY: "",
      OPENROUTER_API_KEY: "",
      CUSTOM_DB_SECRET: "xyz",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.violations.length).toBeGreaterThanOrEqual(7);
      expect(result.violations.join("\n")).toContain("ANTHROPIC_API_KEY");
      expect(result.violations.join("\n")).toContain("GITHUB_TOKEN");
      expect(result.violations.join("\n")).toContain("CUSTOM_DB_SECRET");
    }
  });
});

describe("containerCliEnvironment", () => {
  it("forwards only allow-listed host CLI variables and strips all credentials", () => {
    const env = containerCliEnvironment({
      PATH: "/usr/bin:/bin",
      HOME: "/home/runner",
      DOCKER_HOST: "unix:///var/run/docker.sock",
      XDG_RUNTIME_DIR: "/run/user/1000",
      GITHUB_TOKEN: "never-leak",
      ANTHROPIC_API_KEY: "never-leak",
      OPENROUTER_API_KEY: "never-leak",
      GEMINI_API_KEY: "never-leak",
    });

    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/runner",
      DOCKER_HOST: "unix:///var/run/docker.sock",
      XDG_RUNTIME_DIR: "/run/user/1000",
    });
  });
});

describe("buildCheckContainerArgs", () => {
  it("builds hardened, secret-free Docker run arguments with engineering resource defaults and network=none", () => {
    const built = buildCheckContainerArgs(baseSpec({ env: { CI: "true" } }));
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    expect(built.runtime).toBe("docker");
    expect(built.containerName).toBe("sandcastle-check-abc123");
    expect(built.args).toEqual([
      "run",
      "--rm",
      "--name",
      "sandcastle-check-abc123",
      "--init",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--memory",
      "4g",
      "--cpus",
      "2",
      "--pids-limit",
      "512",
      "--network",
      "none",
      "-v",
      "/tmp/check-copy/tree:/workspace",
      "-w",
      "/workspace",
      "-e",
      "GIT_CEILING_DIRECTORIES=/",
      "-e",
      "HOME=/tmp",
      "-e",
      "CI=true",
      "--entrypoint",
      "sh",
      "node:24-bookworm-slim",
      "-c",
      "npm run check",
    ]);
  });

  it("supports Podman rootless options, SELinux bind mount label, and custom resources", () => {
    const built = buildCheckContainerArgs(
      baseSpec({
        runtime: "podman",
        resources: { memory: "2g", cpus: 1, pidsLimit: 256 },
        selinuxLabel: true,
        user: "1000:1000",
        containerWorkdir: "/work/repo",
        network: "default",
      }),
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    expect(built.args).toContain("--userns=keep-id");
    expect(built.args).toContain("1000:1000");
    expect(built.args).toContain("/tmp/check-copy/tree:/work/repo:z");
    expect(built.args).toContain("GIT_CEILING_DIRECTORIES=/work");
    expect(built.args).not.toContain("--network");
  });

  it("rejects any secret-like env variable before returning container arguments", () => {
    const built = buildCheckContainerArgs(baseSpec({ env: { GITHUB_TOKEN: "" } }));
    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.errors.join("\n")).toContain("GITHUB_TOKEN");
    }
  });

  it("rejects empty or malformed image, command, or containerName", () => {
    const built = buildCheckContainerArgs(
      baseSpec({ image: "bad image", command: "   ", containerName: "../bad", timeoutMs: 0 }),
    );
    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.errors.length).toBeGreaterThanOrEqual(4);
    }
  });
});
