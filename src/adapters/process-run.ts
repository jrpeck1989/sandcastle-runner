/**
 * Runs one shell command as a local child process with a cleared environment
 * and a hard timeout. Only PATH, a throwaway HOME, and explicitly passed
 * variables are visible to the child.
 *
 * The command's process group is killed on exit or timeout. If a detached
 * descendant (`setsid`) keeps stdout/stderr pipes open, the promise settles
 * after `killGraceMs` with `settledByGrace: true`.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessResult } from "../core/check-outcome.ts";

export interface ProcessOptions {
  readonly cwd: string;
  readonly command: string;
  readonly stdin?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** How long to wait for pipes to drain after killing the process group. Defaults to 2000 ms. */
  readonly killGraceMs?: number;
}

const KILL_GRACE_MS = 2_000;

export const runProcess = ({
  cwd,
  command,
  stdin,
  env,
  timeoutMs,
  killGraceMs = KILL_GRACE_MS,
}: ProcessOptions): Promise<ProcessResult> =>
  new Promise((resolve) => {
    const home = mkdtempSync(join(tmpdir(), "sandcastle-process-"));
    const child = spawn("sh", ["-c", command], {
      cwd,
      detached: process.platform !== "win32",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let timedOut = false;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const finish = (exitCode: number | undefined, settledByGrace: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      rmSync(home, { recursive: true, force: true });
      const lines = out.split("\n").filter((line) => line.trim() !== "");
      resolve({
        lines,
        exitCode,
        timedOut,
        settledByGrace,
        ...(error === undefined ? {} : { error }),
      });
    };
    const kill = () => {
      if (process.platform === "win32" || child.pid === undefined) {
        child.kill("SIGKILL");
        return;
      }
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
      }
    };
    const settleAfterGrace = (exitCode: () => number | undefined) => {
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
        child.unref();
        finish(exitCode(), true);
      }, killGraceMs);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
      settleAfterGrace(() => child.exitCode ?? undefined);
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin ?? "");
    child.on("error", (error) => {
      finish(undefined, false, error.message);
    });
    child.on("exit", (code) => {
      if (timedOut || settled) return;
      clearTimeout(timer);
      kill();
      settleAfterGrace(() => code ?? undefined);
    });
    child.on("close", (code) => {
      finish(code ?? undefined, false);
    });
  });
