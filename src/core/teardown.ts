/**
 * Sandcastle 0.19.0's `sandbox.close()` ignores container and worktree removal
 * errors and silently keeps a worktree with uncommitted changes. Teardown is
 * therefore verified after close: anything still present counts as a failure.
 */

export interface TeardownObservation {
  readonly containerExists: boolean;
  readonly worktreeExists: boolean;
  /** Set by Sandcastle when it kept the worktree because of uncommitted changes. */
  readonly preservedWorktreePath: string | undefined;
}

export const teardownLeftovers = (observed: TeardownObservation): string[] => {
  const leftovers: string[] = [];
  if (observed.containerExists) leftovers.push("the sandbox container is still present");
  if (observed.preservedWorktreePath !== undefined) {
    leftovers.push("the worktree was preserved because it had uncommitted changes");
  } else if (observed.worktreeExists) {
    leftovers.push("the worktree is still on disk");
  }
  return leftovers;
};
