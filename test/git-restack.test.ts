/**
 * `createGitRestacker` against real temporary git repositories: replaying an
 * issue branch onto a moved parent, and refusing anything that could lose work.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitRestacker } from "../src/adapters/git-restack.ts";
import { git } from "../src/adapters/git.ts";
import { createTempProject, type TempProject } from "../src/adapters/temp-project.ts";
import { baseRecordMessage, parseBaseRecord } from "../src/core/issue-branch.ts";
import { keptRef } from "../src/core/kept-commits.ts";
import type { BranchRestacker } from "../src/core/restack.ts";

let project: TempProject;
let restacker: BranchRestacker;

beforeEach(async () => {
  project = await createTempProject();
  restacker = createGitRestacker({ repoDir: project.repoDir, gitEnv: project.gitEnv });
});
afterEach(() => {
  project.cleanup();
});

const branchOf = (issue: number) => `factory/issue-${issue}`;

/** Starts an issue branch the way the factory does: one empty base-record commit on the base tip. */
const startBranch = async (issue: number, baseBranch: string): Promise<string> => {
  const sha = await project.remoteTip(baseBranch);
  await project.gitAsPerson(["fetch", "--quiet", "origin"]);
  const record = await project.gitAsPerson(
    ["commit-tree", `${sha}^{tree}`, "-p", sha],
    baseRecordMessage({ issue, branch: baseBranch, sha }),
  );
  await project.gitAsPerson(["push", "--quiet", "origin", `${record}:refs/heads/${branchOf(issue)}`]);
  return record;
};

const inRemote = (args: readonly string[]) => git(args, { cwd: project.remoteDir, env: project.gitEnv });
const restack = (issue: number, baseBranch: string, adoptUnrecorded = false) =>
  restacker.restack({ issue, branch: branchOf(issue), baseBranch, adoptUnrecorded });

/** Issue 1 on main and issue 2 stacked on it, each with one real commit. */
const stackOfTwo = async (): Promise<{ readonly childTip: string }> => {
  await startBranch(1, "main");
  await project.pushAsPerson(branchOf(1), "one.txt", "one\n");
  await startBranch(2, branchOf(1));
  return { childTip: await project.pushAsPerson(branchOf(2), "two.txt", "two\n") };
};

describe("createGitRestacker", { timeout: 60_000 }, () => {
  it("leaves a branch alone when it already sits on its base's current tip", async () => {
    const { childTip } = await stackOfTwo();

    expect(await restack(2, branchOf(1))).toEqual({
      status: "up-to-date",
      tip: childTip,
      baseSha: await project.remoteTip(branchOf(1)),
    });
    expect(await project.remoteTip(branchOf(2))).toBe(childTip);
  });

  it("moves nothing when it may only read, but still recognises a branch that is up to date", async () => {
    const { childTip } = await stackOfTwo();
    const reader = createGitRestacker({ repoDir: project.repoDir, gitEnv: project.gitEnv, readOnly: true });
    const request = { issue: 2, branch: branchOf(2), baseBranch: branchOf(1), adoptUnrecorded: false };
    expect(await reader.restack(request)).toMatchObject({ status: "up-to-date", tip: childTip });

    await project.pushAsPerson(branchOf(1), "one.txt", "one, revised\n");
    const refs = await inRemote(["for-each-ref"]);

    expect(await reader.restack(request)).toMatchObject({ status: "failed" });
    expect(await inRemote(["for-each-ref"])).toBe(refs);
  });

  it("replays a child onto its advanced parent, keeping authorship and saving the old tip", async () => {
    const { childTip } = await stackOfTwo();
    const parentTip = await project.pushAsPerson(branchOf(1), "one.txt", "one, revised\n");

    const result = await restack(2, branchOf(1));

    const newTip = await project.remoteTip(branchOf(2));
    expect(result).toMatchObject({ status: "restacked", oldTip: childTip, newTip, baseSha: parentTip });
    const commits = await project.remoteLog(branchOf(2), parentTip);
    expect(commits.map((commit) => commit.subject)).toEqual(["Change two.txt by hand", "Start factory work on #2"]);
    expect(parseBaseRecord(commits[1]?.message ?? "")).toEqual({ issue: 2, branch: branchOf(1), sha: parentTip });
    expect(await inRemote(["show", `${newTip}:one.txt`])).toBe("one, revised");
    expect(await inRemote(["show", `${newTip}:two.txt`])).toBe("two");
    expect(await inRemote(["log", "-1", "--format=%an <%ae>", newTip])).toBe("A Maintainer <maintainer@example.invalid>");
    if (result.status !== "restacked") throw new Error("expected a restack");
    expect(await project.remoteTip(result.recoveryBranch)).toBe(childTip);
  });

  it("moves a child onto trunk after its parent was squash-merged, without repeating the parent's commits", async () => {
    await stackOfTwo();
    const trunk = await project.pushAsPerson("main", "one.txt", "one\n");

    expect(await restack(2, "main")).toMatchObject({ status: "restacked", baseSha: trunk });
    const subjects = (await project.remoteLog(branchOf(2), trunk)).map((commit) => commit.subject);
    expect(subjects).toEqual(["Change two.txt by hand", "Start factory work on #2"]);
  });

  it("accepts a branch GitHub already rebased after a merge and refreshes its record", async () => {
    await stackOfTwo();
    const trunk = await project.pushAsPerson("main", "one.txt", "one\n");
    await project.gitAsPerson(["fetch", "--quiet", "origin"]);
    await project.gitAsPerson(["checkout", "--quiet", "-B", "server-rebase", `origin/${branchOf(2)}`]);
    await project.gitAsPerson(["rebase", "--quiet", "--keep-empty", "--onto", "origin/main", `origin/${branchOf(1)}`]);
    await project.gitAsPerson(["push", "--quiet", "--force", "origin", `HEAD:${branchOf(2)}`]);

    expect(await restack(2, "main")).toMatchObject({ status: "restacked" });
    const commits = await project.remoteLog(branchOf(2), trunk);
    expect(commits).toHaveLength(2);
    expect(parseBaseRecord(commits[1]?.message ?? "")).toEqual({ issue: 2, branch: "main", sha: trunk });
  });

  it("pushes nothing on a conflict and names the commit and files", async () => {
    await startBranch(1, "main");
    await project.pushAsPerson(branchOf(1), "shared.txt", "start\n");
    await startBranch(2, branchOf(1));
    const childTip = await project.pushAsPerson(branchOf(2), "shared.txt", "child\n");
    await project.pushAsPerson(branchOf(1), "shared.txt", "parent\n");
    const refsBefore = await inRemote(["for-each-ref"]);

    expect(await restack(2, branchOf(1))).toMatchObject({
      status: "conflict",
      tip: childTip,
      commit: childTip,
      files: ["shared.txt"],
    });
    expect(await inRemote(["for-each-ref"])).toBe(refsBefore);
  });

  it("never overwrites a commit pushed while the restack was being prepared", async () => {
    await stackOfTwo();
    await project.pushAsPerson(branchOf(1), "one.txt", "one, revised\n");
    // The wrapper lets the fetch finish, then a maintainer pushes before the restacked branch does.
    const marker = join(project.root, "raced");
    const racer = join(project.root, "upload-pack-then-push.sh");
    const push = [
      "git fetch --quiet origin",
      `git checkout --quiet -B race origin/${branchOf(2)}`,
      "git -c user.name=R -c user.email=r@example.invalid commit --quiet --allow-empty -m 'Late work'",
      `git push --quiet origin race:${branchOf(2)}`,
    ].join(" && ");
    writeFileSync(
      racer,
      `#!/bin/sh\ngit-upload-pack "$@"\nstatus=$?\nif [ ! -e '${marker}' ]; then\n  touch '${marker}'\n  (cd '${project.personDir}' && unset GIT_DIR && ${push}) >/dev/null 2>&1 </dev/null\nfi\nexit $status\n`,
      { mode: 0o755 },
    );
    await git(["config", "remote.origin.uploadpack", racer], { cwd: project.repoDir, env: project.gitEnv });

    expect(await restack(2, branchOf(1))).toMatchObject({ status: "failed" });
    expect(await inRemote(["log", "-1", "--format=%s", branchOf(2)])).toBe("Late work");
  });

  it("refuses a branch with its own merge commit, which a replay would flatten", async () => {
    await stackOfTwo();
    await project.pushAsPerson("side", "side.txt", "side\n");
    await project.gitAsPerson(["checkout", "--quiet", branchOf(2)]);
    await project.gitAsPerson(["merge", "--quiet", "--no-ff", "-m", "Merge side", "side"]);
    await project.gitAsPerson(["push", "--quiet", "origin", branchOf(2)]);
    const tip = await project.remoteTip(branchOf(2));
    await project.pushAsPerson(branchOf(1), "one.txt", "one, revised\n");

    const result = await restack(2, branchOf(1));
    expect(result).toMatchObject({ status: "refused", tip });
    expect(result.status === "refused" ? result.detail : "").toMatch(/merge commit/);
    expect(await project.remoteTip(branchOf(2))).toBe(tip);
  });

  it("refuses while the runner's clone holds unpublished commits for the branch", async () => {
    const { childTip } = await stackOfTwo();
    await project.pushAsPerson(branchOf(1), "one.txt", "one, revised\n");
    const inRepo = { cwd: project.repoDir, env: project.gitEnv };
    await git(["fetch", "--quiet", "origin"], inRepo);
    const unpublished = await git(
      ["-c", "user.name=F", "-c", "user.email=f@example.invalid", "commit-tree", `${childTip}^{tree}`, "-p", childTip, "-m", "Kept"],
      inRepo,
    );
    await git(["update-ref", keptRef(branchOf(2)), unpublished], inRepo);

    const result = await restack(2, branchOf(1));
    expect(result.status === "refused" ? result.detail : "").toMatch(/unpublished/);
    expect(await project.remoteTip(branchOf(2))).toBe(childTip);
    expect(await git(["rev-parse", keptRef(branchOf(2))], inRepo)).toBe(unpublished);
  });

  it("adopts a branch with no base record only when a human handed it back", async () => {
    await project.pushAsPerson(branchOf(3), "three.txt", "three\n");
    const base = await project.remoteTip("main");

    expect(await restack(3, "main")).toMatchObject({ status: "refused" });
    expect(await restack(3, "main", true)).toMatchObject({ status: "restacked", baseSha: base });
    const subjects = (await project.remoteLog(branchOf(3), base)).map((commit) => commit.subject);
    expect(subjects).toEqual(["Change three.txt by hand", "Start factory work on #3"]);
  });

  it("refuses a branch that records its base twice", async () => {
    await startBranch(1, "main");
    const tip = await project.remoteTip(branchOf(1));
    const forged = await project.gitAsPerson(
      ["commit-tree", `${tip}^{tree}`, "-p", tip],
      baseRecordMessage({ issue: 1, branch: "main", sha: tip }),
    );
    await project.gitAsPerson(["push", "--quiet", "origin", `${forged}:${branchOf(1)}`]);
    await project.pushAsPerson("main", "trunk.txt", "moved\n");

    expect(await restack(1, "main")).toMatchObject({ status: "refused", tip: forged });
  });
});
