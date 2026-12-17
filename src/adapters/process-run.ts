/**
 * Runs one shell command as a local child process with a cleared environment
 * and a strict wall-clock limit. The child receives only PATH, a throwaway
 * HOME, and explicitly passed variables — never host credentials.
 *
 * The POSIX process group is SIGKILLed on exit or timeout so ordinary
 * background children (`something &`) never outlive the command. If a process
 * detached itself into a new session (`setsid`) and holds stdio pipes open,
 * `killGraceMs` bounds the pipe-drain wait and settles with
 * `settlement: "grace"` and `settledByGrace: true`.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessResult, ProcessSettlement } from "../core/process-result.ts";

export type { ProcessResult, ProcessSettlement };

export interface ProcessOptions {
  readonly cwd: string;
  readonly command: string;
  readonly stdin?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** How long to wait for output pipes to close after killing the process group. Defaults to 2s. */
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

    const finish = (exitCode: number | undefined, settlement: ProcessSettlement, error?: string) => {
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
        settlement,
        settledByGrace: settlement === "grace",
        ...(error === undefined ? {} : { error }),
      });
    };

    const killGroup = () => {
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
        finish(exitCode(), "grace");
      }, killGraceMs);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
      settleAfterGrace(() => child.exitCode ?? undefined);
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin ?? "");

    child.on("error", (error) => {
      finish(undefined, "error", error.message);
    });
    child.on("exit", (code) => {
      if (timedOut || settled) return;
      clearTimeout(timer);
      killGroup();
      settleAfterGrace(() => code ?? undefined);
    });
    child.on("close", (code) => {
      finish(code ?? undefined, "close");
    });
  });
