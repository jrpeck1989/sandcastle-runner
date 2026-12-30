import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createContainerCheckRunner,
  type ContainerExecCall,
  type ContainerExecFn,
} from "../src/adapters/check-container.ts";
import { checkOutcome } from "../src/core/check-outcome.ts";

const findLocalDockerTestImage = (): string | null => {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 3_000 });
    for (const candidate of ["node:24-bookworm-slim", "alpine:latest", "busybox:latest"]) {
      try {
        execFileSync("docker", ["image", "inspect", candidate], { stdio: "ignore", timeout: 2_000 });
        return candidate;
      } catch {
        // Try next locally cached image without pulling from the network.
      }
    }
    return null;
  } catch {
    return null;
  }
};

const LOCAL_DOCKER_IMAGE = findLocalDockerTestImage();
const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("createContainerCheckRunner", () => {
  it("runs checks in a fresh hardened secret-free container with cleared host CLI env", async () => {
    const calls: ContainerExecCall[] = [];
    const exec: ContainerExecFn = (call) => {
      calls.push(call);
      return Promise.resolve({ lines: ["all checks passed"], exitCode: 0, timedOut: false });
    };

    const runner = createContainerCheckRunner({
      runtime: "docker",
      image: "node:24-bookworm-slim",
      env: { CI: "true" },
      hostEnv: {
        PATH: "/usr/bin:/bin",
        HOME: "/home/runner",
        DOCKER_HOST: "unix:///var/run/docker.sock",
        GITHUB_TOKEN: "gh-secret-must-not-leak",
        ANTHROPIC_API_KEY: "claude-secret-must-not-leak",
        GEMINI_API_KEY: "gemini-secret-must-not-leak",
        OPENROUTER_API_KEY: "or-secret-must-not-leak",
      },
      exec,
    });

    const first = await runner({
      workspaceHostDir: "/tmp/check-1/tree",
      ceilingDir: "/tmp/check-1",
      command: "npm run check",
      timeoutMs: 30_000,
    });
    const second = await runner({
      workspaceHostDir: "/tmp/check-2/tree",
      ceilingDir: "/tmp/check-2",
      command: "npm run check",
      timeoutMs: 30_000,
    });

    expect(first).toEqual({ lines: ["all checks passed"], exitCode: 0, timedOut: false });
    expect(second).toEqual({ lines: ["all checks passed"], exitCode: 0, timedOut: false });
    expect(calls).toHaveLength(2);

    const [call1, call2] = calls;
    expect(call1).toBeDefined();
    expect(call2).toBeDefined();
    if (call1 === undefined || call2 === undefined) return;

    expect(call1.command).toBe("docker");
    expect(call1.args).toContain("--rm");
    expect(call1.args).toContain("--cap-drop");
    expect(call1.args).toContain("ALL");
    expect(call1.args).toContain("no-new-privileges");
    expect(call1.args).toContain("--network");
    expect(call1.args).toContain("none");
    expect(call1.args).toContain("/tmp/check-1/tree:/workspace");
    expect(call1.args).toContain("CI=true");

    // Host secrets never reach the container CLI process or container args.
    expect(call1.env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/runner",
      DOCKER_HOST: "unix:///var/run/docker.sock",
    });
    expect(call1.args.join(" ")).not.toContain("GITHUB_TOKEN");
    expect(call1.args.join(" ")).not.toContain("ANTHROPIC_API_KEY");
    expect(call1.args.join(" ")).not.toContain("GEMINI_API_KEY");
    expect(call1.args.join(" ")).not.toContain("OPENROUTER_API_KEY");

    // Each check gets its own fresh unique container name.
    const name1 = call1.args[call1.args.indexOf("--name") + 1];
    const name2 = call2.args[call2.args.indexOf("--name") + 1];
    expect(name1).toMatch(/^sandcastle-check-[0-9a-f]+$/);
    expect(name2).toMatch(/^sandcastle-check-[0-9a-f]+$/);
    expect(name1).not.toBe(name2);
  });

  it("refuses to spawn any container when a secret-like variable is configured", async () => {
    const calls: ContainerExecCall[] = [];
    const runner = createContainerCheckRunner({
      runtime: "docker",
      image: "node:24-bookworm-slim",
      env: { ANTHROPIC_API_KEY: "" },
      exec: (call) => {
        calls.push(call);
        return Promise.resolve({ lines: [], exitCode: 0, timedOut: false });
      },
    });

    const run = await runner({
      workspaceHostDir: "/tmp/check-1/tree",
      ceilingDir: "/tmp/check-1",
      command: "npm run check",
      timeoutMs: 30_000,
    });

    expect(calls).toEqual([]);
    expect(checkOutcome("npm run check", run)).toEqual({
      status: "not-run",
      reason: expect.stringContaining("ANTHROPIC_API_KEY") as string,
    });
  });

  it("force-removes the named container on timeout so no check process outlives the limit", async () => {
    const calls: ContainerExecCall[] = [];
    const runner = createContainerCheckRunner({
      runtime: "podman",
      image: "node:24-bookworm-slim",
      exec: (call) => {
        calls.push(call);
        if (call.args[0] === "run") {
          return Promise.resolve({ lines: ["running..."], exitCode: undefined, timedOut: true });
        }
        return Promise.resolve({ lines: [], exitCode: 0, timedOut: false });
      },
    });

    const run = await runner({
      workspaceHostDir: "/tmp/check-timeout/tree",
      ceilingDir: "/tmp/check-timeout",
      command: "sleep 60",
      timeoutMs: 1_000,
    });

    expect(run.timedOut).toBe(true);
    expect(calls).toHaveLength(2);
    const runCall = calls[0];
    const rmCall = calls[1];
    expect(runCall?.command).toBe("podman");
    const containerName = runCall?.args[runCall.args.indexOf("--name") + 1];
    expect(rmCall).toMatchObject({
      command: "podman",
      args: ["rm", "-f", containerName],
    });
  });

  it("clamps default and configured container CPUs to availableCpus", async () => {
    const cpuArgFor = async (options: {
      resources?: { memory: string; cpus: number; pidsLimit: number };
      availableCpus?: number;
    }): Promise<string | undefined> => {
      const calls: ContainerExecCall[] = [];
      const runner = createContainerCheckRunner({
        runtime: "docker",
        image: "node:24-bookworm-slim",
        ...options,
        exec: (call) => {
          calls.push(call);
          return Promise.resolve({ lines: [], exitCode: 0, timedOut: false });
        },
      });
      await runner({
        workspaceHostDir: "/tmp/check-cpu/tree",
        ceilingDir: "/tmp/check-cpu",
        command: "npm run check",
        timeoutMs: 30_000,
      });
      const args = calls[0]?.args ?? [];
      const idx = args.indexOf("--cpus");
      return idx === -1 ? undefined : args[idx + 1];
    };

    // Default 4 CPUs clamped down on a 2-CPU host, preserved on 4-CPU and 8-CPU hosts.
    expect(await cpuArgFor({ availableCpus: 2 })).toBe("2");
    expect(await cpuArgFor({ availableCpus: 4 })).toBe("4");
    expect(await cpuArgFor({ availableCpus: 8 })).toBe("4");

    // Explicit resources exceeding host CPUs are clamped; lower requests are preserved.
    expect(await cpuArgFor({ resources: { memory: "8g", cpus: 8, pidsLimit: 1024 }, availableCpus: 4 })).toBe("4");
    expect(await cpuArgFor({ resources: { memory: "4g", cpus: 2, pidsLimit: 512 }, availableCpus: 4 })).toBe("2");

    // Omitting availableCpus defaults to os.availableParallelism().
    expect(await cpuArgFor({})).toBe(String(Math.min(4, availableParallelism())));
  });

  it.skipIf(LOCAL_DOCKER_IMAGE === null)(
    "executes a real secret-free Docker container when a local image is cached",
    async () => {
      const workspaceDir = mkdtempSync(join(tmpdir(), "sandcastle-docker-check-"));
      tempDirs.push(workspaceDir);
      writeFileSync(join(workspaceDir, "check.sh"), "#!/bin/sh\nenv\n");

      const runner = createContainerCheckRunner({
        runtime: "docker",
        image: LOCAL_DOCKER_IMAGE ?? "alpine:latest",
        env: { CHECK_MARKER: "secret-free-ok" },
        hostEnv: {
          ...process.env,
          GITHUB_TOKEN: "host-gh-token-must-not-enter",
          ANTHROPIC_API_KEY: "host-anthropic-key-must-not-enter",
        },
      });

      const run = await runner({
        workspaceHostDir: workspaceDir,
        ceilingDir: workspaceDir,
        command: "sh check.sh",
        timeoutMs: 20_000,
      });

      expect(checkOutcome("sh check.sh", run)).toEqual({ status: "passed" });
      const output = run.lines.join("\n");
      expect(output).toContain("CHECK_MARKER=secret-free-ok");
      expect(output).not.toContain("GITHUB_TOKEN");
      expect(output).not.toContain("ANTHROPIC_API_KEY");
      expect(output).not.toContain("host-gh-token-must-not-enter");
      expect(output).not.toContain("host-anthropic-key-must-not-enter");
    },
    30_000,
  );
});
