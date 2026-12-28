/**
 * `RepairStateStore` for GitHub Actions, where no disk survives a run: one git
 * ref per ticket under `refs/sandcastle/repair-state/`, holding one JSON file.
 *
 * These refs are not branches, so they start no workflow and show in no branch
 * list. Reading needs contents:read and saving needs contents:write. A save is
 * pinned to the version that was read, so two runs can never overwrite each
 * other's budget. A damaged record is an error, never a fresh budget.
 */
import { errorMessage } from "../core/bounded-sandbox.ts";
import type { TicketId } from "../core/dependency-graph.ts";
import { parseRepairState, type RepairStateStore } from "../core/repair-state.ts";
import { ORCHESTRATOR_GIT_FLAGS, ORCHESTRATOR_IDENTITY } from "./git-workspace.ts";
import { git, gitTry, type GitOptions } from "./git.ts";

const REF_ROOT = "refs/sandcastle/repair-state";
const FILE = "repair-state.json";

/** Dots are encoded too, because git refuses names such as `a..b` and `a.lock`. */
export const repairStateRef = (ticketId: TicketId): string => `${REF_ROOT}/${encodeURIComponent(ticketId).replaceAll(".", "%2E")}`;

export const createGitRepairStateStore = (options: {
  /** A clone whose `origin` is the consumer repository. */
  readonly repoDir: string;
  readonly gitEnv?: Readonly<Record<string, string>>;
}): RepairStateStore => {
  const inRepo: GitOptions = { cwd: options.repoDir, ...(options.gitEnv === undefined ? {} : { env: options.gitEnv }) };
  const run = (args: readonly string[], stdin?: string) =>
    git([...ORCHESTRATOR_GIT_FLAGS, ...args], { ...inRepo, ...(stdin === undefined ? {} : { stdin }) });

  let fetched: Promise<unknown> | undefined;
  const fetchOnce = (): Promise<unknown> =>
    (fetched ??= run([
      "fetch",
      "--quiet",
      "--no-tags",
      "--prune",
      "--no-write-fetch-head",
      "--no-auto-maintenance",
      "origin",
      `+${REF_ROOT}/*:${REF_ROOT}/*`,
    ]));
  const tipOf = async (ref: string): Promise<string | null> => {
    const found = await gitTry([...ORCHESTRATOR_GIT_FLAGS, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], inRepo);
    return found.code === 0 ? found.stdout.trim() : null;
  };

  return {
    load: async (repositoryId, ticketId) => {
      await fetchOnce();
      const ref = repairStateRef(ticketId);
      const tip = await tipOf(ref);
      if (tip === null) return null;
      let raw: unknown;
      try {
        raw = JSON.parse(await run(["show", `${tip}:${FILE}`]));
      } catch (error) {
        throw new Error(`The repair state in ${ref} is damaged: ${errorMessage(error)}`, { cause: error });
      }
      const parsed = parseRepairState(raw);
      if (!parsed.ok) throw new Error(`The repair state in ${ref} is damaged: ${parsed.reason}`);
      if (parsed.state.ticketId !== ticketId || parsed.state.repositoryId.toLowerCase() !== repositoryId.toLowerCase()) {
        throw new Error(`The repair state in ${ref} belongs to ${parsed.state.repositoryId} ticket ${parsed.state.ticketId}`);
      }
      return parsed.state;
    },
    save: async (state) => {
      await fetchOnce();
      const ref = repairStateRef(state.ticketId);
      const before = await tipOf(ref);
      const blob = await run(["hash-object", "-w", "--stdin"], `${JSON.stringify(state, null, 2)}\n`);
      const tree = await run(["mktree"], `100644 blob ${blob}\t${FILE}\n`);
      const commit = await run([...ORCHESTRATOR_IDENTITY, "commit-tree", tree], `Repair state of ticket ${state.ticketId}\n`);
      if (commit === before) return;
      await run(["push", "--quiet", `--force-with-lease=${ref}:${before ?? ""}`, "origin", `${commit}:${ref}`]);
      await run(["update-ref", ref, commit]);
    },
  };
};
