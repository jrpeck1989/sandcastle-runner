/**
 * Thin Docker and Podman container runtime commands: building images,
 * inspecting containers for verified teardown, and forced container removal.
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { ContainerRuntime } from "../core/config-schema.ts";

const execFileAsync = promisify(execFile);
const TAIL_LINES = 20;

export interface BuildContainerImageOptions {
  readonly runtime: ContainerRuntime;
  readonly contextDir: string;
  readonly imageName: string;
  readonly signal: AbortSignal;
  readonly onLine: (line: string) => void;
}

export const buildContainerImage = ({
  runtime,
  contextDir,
  imageName,
  signal,
  onLine,
}: BuildContainerImageOptions): Promise<void> =>
  new Promise((resolve, reject) => {
    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;
    const tail: string[] = [];
    const args = [
      "build",
      "--progress=plain",
      "-t",
      imageName,
      "--build-arg",
      `AGENT_UID=${uid}`,
      "--build-arg",
      `AGENT_GID=${gid}`,
      contextDir,
    ];
    const child = spawn(runtime, args, { signal, stdio: ["ignore", "pipe", "pipe"] });
    const collect = (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.trim() === "") continue;
        onLine(line);
        tail.push(line);
        if (tail.length > TAIL_LINES) tail.shift();
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${runtime} build exited with code ${String(code)}:\n${tail.join("\n")}`));
    });
  });

export const inspectContainerExists = async (
  runtime: ContainerRuntime,
  containerId: string | undefined,
): Promise<boolean> => {
  if (containerId === undefined || containerId.trim() === "") return false;
  try {
    await execFileAsync(runtime, ["container", "inspect", containerId]);
    return true;
  } catch {
    return false;
  }
};

export const forceRemoveContainer = async (runtime: ContainerRuntime, containerId: string): Promise<void> => {
  await execFileAsync(runtime, ["rm", "-f", containerId]);
};

export const checkRuntimeAvailable = async (runtime: ContainerRuntime): Promise<boolean> => {
  try {
    await execFileAsync(runtime, ["info"]);
    return true;
  } catch {
    return false;
  }
};
