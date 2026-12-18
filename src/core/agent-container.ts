/**
 * Pure `docker run` / `podman run` arguments for one harness invocation that
 * works directly in a host directory.
 *
 * The delivery engine reads an agent's commits and leftover files from the
 * disposable clone it handed out, so that exact directory is bind-mounted. No
 * second worktree is made and no host-side git runs inside it.
 */
import type { ContainerRuntime } from "./config-schema.ts";
import { wrapHookCommand, type SandboxContainerSpec } from "./sandbox-policy.ts";

/** Where every sandbox image expects the repository. */
export const AGENT_WORKSPACE_DIR = "/home/agent/workspace";

/** Docker and Podman exit with 125 when the container itself could not be started. */
export const CONTAINER_START_FAILED = 125;

/** The commit identity inside the disposable clone; the orchestrator never trusts this clone's config. */
const AGENT_IDENTITY = [
  "git config user.name 'Sandcastle Agent' </dev/null 2>/dev/null || true",
  "git config user.email 'agent@users.noreply.github.com' </dev/null 2>/dev/null || true",
] as const;

export interface AgentContainerSpec {
  readonly spec: SandboxContainerSpec;
  readonly workspaceHostDir: string;
  readonly containerName: string;
  /** Names only. The values travel in the container CLI's own environment, never on its command line. */
  readonly envNames: readonly string[];
  /** `uid:gid` to run as, when the image's own user would not own the clone. */
  readonly user?: string;
  readonly setupHooks?: readonly string[];
  readonly hookTimeoutSeconds?: number;
  readonly command: string;
}

const networkFor = ({ egress }: SandboxContainerSpec): string | undefined =>
  egress.networkMode === "none" ? "none" : egress.networkMode === "restricted" ? egress.networkName : undefined;

/** True when the config asks for a host allow-list that nothing on this machine enforces. */
export const egressIsUnenforced = ({ egress }: Pick<SandboxContainerSpec, "egress">): boolean =>
  egress.networkMode === "restricted" && egress.networkName === undefined;

export const buildAgentContainerArgs = (input: AgentContainerSpec): readonly string[] => {
  const { spec } = input;
  const podman = (spec.runtime satisfies ContainerRuntime) === "podman";
  const network = networkFor(spec);
  const script = [
    ...AGENT_IDENTITY,
    ...(input.setupHooks ?? []).map(
      (hook) => `${wrapHookCommand(hook, input.hookTimeoutSeconds)} </dev/null >/dev/null || exit ${String(CONTAINER_START_FAILED)}`,
    ),
    input.command,
  ].join("\n");

  return [
    "run",
    "--rm",
    "-i",
    "--name",
    input.containerName,
    "--init",
    ...spec.capDrop.flatMap((capability) => ["--cap-drop", capability]),
    ...spec.runArgs,
    "--memory",
    spec.resources.memory,
    "--cpus",
    String(spec.resources.cpus),
    "--pids-limit",
    String(spec.resources.pidsLimit),
    ...(network === undefined ? [] : ["--network", network]),
    ...(podman ? ["--userns=keep-id"] : []),
    ...(input.user === undefined ? [] : ["--user", input.user]),
    "-v",
    `${input.workspaceHostDir}:${AGENT_WORKSPACE_DIR}${podman ? ":z" : ""}`,
    ...spec.mounts.flatMap(({ source, target, readOnly }) => ["-v", `${source}:${target}${readOnly ? ":ro" : ""}`]),
    "-w",
    AGENT_WORKSPACE_DIR,
    ...input.envNames.flatMap((name) => ["-e", name]),
    "--entrypoint",
    "sh",
    spec.imageName,
    "-c",
    script,
  ];
};
