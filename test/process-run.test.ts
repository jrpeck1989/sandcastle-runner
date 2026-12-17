import { describe, expect, it } from "vitest";
import { runProcess } from "../src/adapters/process-run.ts";

const cwd = new URL(".", import.meta.url).pathname;

/**
 * Starts `sleep 6` in its own session (like `setsid`) inheriting stdout/stderr,
 * prints its PID, and runs `then`.
 */
const escapee = (then: string): string =>
  `'${process.execPath}' -e 'const c = require("node:child_process").spawn("sleep", ["6"], { detached: true, stdio: "inherit" }); console.log(c.pid); c.unref(); ${then}'`;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const stop = (pid: string | undefined): void => {
  if (pid === undefined || !/^\d+$/.test(pid)) return;
  try {
    process.kill(Number(pid), "SIGKILL");
  } catch {
    // Already gone.
  }
};

describe("runProcess", () => {
  it("settles via the grace timer when a detached descendant keeps pipes open past timeout", async () => {
    const result = await runProcess({
      cwd,
      command: `echo started; ${escapee("setTimeout(() => {}, 6000);")}`,
      timeoutMs: 300,
      killGraceMs: 250,
    });
    const escapeePid = result.lines[1];
    try {
      expect(result).toMatchObject({
        timedOut: true,
        settledByGrace: true,
        lines: ["started", expect.stringMatching(/^\d+$/) as string],
      });
      // Proves the grace path settled while the detached descendant was still alive holding the pipes.
      expect(escapeePid).toBeDefined();
      expect(alive(Number(escapeePid))).toBe(true);
    } finally {
      stop(escapeePid);
    }
  });

  it("reports the real exit code via the grace timer when a detached descendant holds pipes after normal exit", async () => {
    const result = await runProcess({ cwd, command: `${escapee("")}; exit 3`, timeoutMs: 20_000, killGraceMs: 200 });
    const escapeePid = result.lines[0];
    try {
      expect(result).toEqual({
        lines: [expect.stringMatching(/^\d+$/) as string],
        exitCode: 3,
        timedOut: false,
        settledByGrace: true,
      });
      expect(escapeePid).toBeDefined();
      expect(alive(Number(escapeePid))).toBe(true);
    } finally {
      stop(escapeePid);
    }
  });

  it("stops ordinary background children when the command exits normally without needing the grace path", async () => {
    const result = await runProcess({ cwd, command: "sleep 30 & echo $!", timeoutMs: 20_000 });
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, settledByGrace: false });
    const pid = Number(result.lines[0]);
    try {
      await expect.poll(() => alive(pid), { timeout: 1_500, interval: 20 }).toBe(false);
    } finally {
      stop(result.lines[0]);
    }
  });

  it("waits for pipes to close normally when killing the process group terminates all children", async () => {
    const result = await runProcess({ cwd, command: "(sleep 5; echo late) & wait", timeoutMs: 250 });
    expect(result).toMatchObject({ timedOut: true, settledByGrace: false, lines: [] });
  });

  it("survives a command that exits without reading stdin", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        runProcess({ cwd, command: "echo done", stdin: "x".repeat(1_000_000), timeoutMs: 20_000 }),
      ),
    );
    for (const result of results) {
      expect(result).toEqual({ lines: ["done"], exitCode: 0, timedOut: false, settledByGrace: false });
    }
  });

  it("exposes only PATH, a throwaway HOME, and explicitly passed variables", async () => {
    process.env.RUNNER_ORCHESTRATOR_ONLY = "orchestrator-secret";
    try {
      const result = await runProcess({ cwd, command: "env", env: { HANDED: "yes" }, timeoutMs: 20_000 });
      const names = result.lines.map((line) => line.split("=")[0]);
      expect(names).toEqual(expect.arrayContaining(["PATH", "HOME", "HANDED"]));
      expect(names).not.toContain("RUNNER_ORCHESTRATOR_ONLY");
    } finally {
      delete process.env.RUNNER_ORCHESTRATOR_ONLY;
    }
  });

  it("reports a command that could not start", async () => {
    const result = await runProcess({ cwd: "/no/such/directory/here", command: "true", timeoutMs: 5_000 });
    expect(result).toMatchObject({
      exitCode: undefined,
      timedOut: false,
      error: expect.stringContaining("ENOENT") as string,
    });
  });
});
