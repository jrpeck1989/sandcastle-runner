import { describe, expect, it } from "vitest";
import { runProcess } from "../src/adapters/process-run.ts";

const cwd = new URL(".", import.meta.url).pathname;

/**
 * Starts `sleep 30` in its own POSIX session (`detached: true`) with inherited
 * stdio pipes and prints its PID so tests can deterministically verify whether
 * `runProcess` settled via the grace-period path while the pipe holder is still alive.
 */
const escapee = (then: string): string =>
  `'${process.execPath}' -e 'const c = require("node:child_process").spawn("sleep", ["30"], { detached: true, stdio: "inherit" }); console.log(c.pid); c.unref(); ${then}'`;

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
    // Already exited.
  }
};

describe("running a local process", () => {
  it("deterministically proves the grace-period kill path when a detached child holds stdout open past timeoutMs", async () => {
    const result = await runProcess({
      cwd,
      command: `echo started; ${escapee("setTimeout(() => {}, 30000);")}`,
      timeoutMs: 250,
      killGraceMs: 150,
    });
    const escapeePid = result.lines[1];
    try {
      expect(result).toMatchObject({
        timedOut: true,
        settlement: "grace",
        settledByGrace: true,
        lines: ["started", expect.stringMatching(/^\d+$/) as string],
      });
      // Proves runProcess genuinely settled via grace timer while the detached descendant was still alive holding the pipes.
      expect(escapeePid).toBeDefined();
      expect(alive(Number(escapeePid))).toBe(true);
    } finally {
      stop(escapeePid);
    }
  });

  it("deterministically proves grace settlement with real exit code when a detached child holds stdout after normal exit", async () => {
    const result = await runProcess({
      cwd,
      command: `${escapee("")}; exit 3`,
      timeoutMs: 20_000,
      killGraceMs: 150,
    });
    const escapeePid = result.lines[0];
    try {
      expect(result).toEqual({
        lines: [expect.stringMatching(/^\d+$/) as string],
        exitCode: 3,
        timedOut: false,
        settlement: "grace",
        settledByGrace: true,
      });
      expect(escapeePid).toBeDefined();
      expect(alive(Number(escapeePid))).toBe(true);
    } finally {
      stop(escapeePid);
    }
  });

  it("kills ordinary background children in the process group and settles via normal pipe close", async () => {
    const result = await runProcess({ cwd, command: "sleep 30 & echo $!", timeoutMs: 20_000 });
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, settlement: "close", settledByGrace: false });
    const pid = Number(result.lines[0]);
    try {
      await expect.poll(() => alive(pid), { timeout: 1_500, interval: 20 }).toBe(false);
    } finally {
      stop(result.lines[0]);
    }
  });

  it("kills process-group sleepers on timeout and settles via close when every holder dies", async () => {
    const result = await runProcess({ cwd, command: "(sleep 10; echo late) & wait", timeoutMs: 200, killGraceMs: 1_500 });
    expect(result).toMatchObject({ timedOut: true, settlement: "close", settledByGrace: false, lines: [] });
  });

  it("survives a command that exits immediately without reading large stdin", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        runProcess({ cwd, command: "echo done", stdin: "x".repeat(1_000_000), timeoutMs: 20_000 }),
      ),
    );
    for (const result of results) {
      expect(result).toEqual({
        lines: ["done"],
        exitCode: 0,
        timedOut: false,
        settlement: "close",
        settledByGrace: false,
      });
    }
  });

  it("clears host environment and provides only PATH, throwaway HOME, and explicit env", async () => {
    process.env.SANDCASTLE_ORCHESTRATOR_ONLY = "orchestrator-secret";
    try {
      const result = await runProcess({ cwd, command: "env", env: { HANDED: "yes" }, timeoutMs: 20_000 });
      const names = result.lines.map((line) => line.split("=")[0]);
      expect(names).toEqual(expect.arrayContaining(["PATH", "HOME", "HANDED"]));
      expect(names).not.toContain("SANDCASTLE_ORCHESTRATOR_ONLY");
    } finally {
      delete process.env.SANDCASTLE_ORCHESTRATOR_ONLY;
    }
  });

  it("reports spawn errors with settlement error", async () => {
    const result = await runProcess({ cwd: "/no/such/directory/here", command: "true", timeoutMs: 5_000 });
    expect(result).toMatchObject({
      exitCode: undefined,
      timedOut: false,
      settlement: "error",
      settledByGrace: false,
      error: expect.stringContaining("ENOENT") as string,
    });
  });
});
