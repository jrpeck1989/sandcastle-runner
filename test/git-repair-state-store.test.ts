/** The git-ref repair-state store against a real remote, as two separate workflow runs would use it. */
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitRepairStateStore, repairStateRef } from "../src/adapters/git-repair-state-store.ts";
import { git } from "../src/adapters/git.ts";
import { createTempProject, type TempProject } from "../src/adapters/temp-project.ts";
import { emptyRepairState } from "../src/core/repair-state.ts";

const REPO = "example-org/example-repo";
let project: TempProject;
let clones = 0;

beforeEach(async () => {
  project = await createTempProject();
});
afterEach(() => {
  project.cleanup();
});

/** A store in its own fresh clone, as a new workflow run has. */
const newRun = async () => {
  const repoDir = join(project.root, `run-${String(clones++)}`);
  await git(["clone", "--quiet", "--no-checkout", project.remoteDir, repoDir], { cwd: project.root, env: project.gitEnv });
  return createGitRepairStateStore({ repoDir, gitEnv: project.gitEnv });
};
const inRemote = (args: readonly string[]) => git(args, { cwd: project.remoteDir, env: project.gitEnv });
const state = (cycles: number) => ({ ...emptyRepairState(REPO, "7"), ordinaryFixCycles: cycles });

describe("createGitRepairStateStore", { timeout: 60_000 }, () => {
  it("carries a ticket's budget from one run to the next, without making a branch", async () => {
    const first = await newRun();
    expect(await first.load(REPO, "7")).toBeNull();
    await first.save(state(1));
    await first.save(state(2));

    expect(await (await newRun()).load(REPO, "7")).toEqual(state(2));
    expect(await inRemote(["for-each-ref", "--format=%(refname)"])).toBe("refs/heads/main\nrefs/sandcastle/repair-state/7");
  });

  it("never overwrites what another run saved in the meantime", async () => {
    const [mine, theirs] = [await newRun(), await newRun()];
    await mine.load(REPO, "7");
    await theirs.save(state(3));

    await expect(mine.save(state(1))).rejects.toThrow();
    expect(await (await newRun()).load(REPO, "7")).toEqual(state(3));
  });

  it("refuses a damaged record and one that belongs to another ticket", async () => {
    await (await newRun()).save(state(1));
    await inRemote(["update-ref", repairStateRef("8"), repairStateRef("7")]);
    await expect((await newRun()).load(REPO, "8")).rejects.toThrow("belongs to");

    await inRemote(["update-ref", repairStateRef("7"), "refs/heads/main"]);
    await expect((await newRun()).load(REPO, "7")).rejects.toThrow("damaged");
  });

  it.each(["a..b", "x.lock", "ENG-12", "a b/c"])("makes a valid ref name for %j", async (ticketId) => {
    await inRemote(["check-ref-format", repairStateRef(ticketId)]);
  });
});
