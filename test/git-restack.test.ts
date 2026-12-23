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
import { savePublishedHead } from "../src/adapters/published-head.ts";
import { baseRecordMessage, parseBaseRecord } from "../src/core/issue-branch.ts";
import { keptRef } from "../src/core/kept-commits.ts";
import type { BranchRestacker } from "../src/core/restack.ts";
import { mergeOnGitHub, rebaseLikeGitHub, rebaseStackButton } from "./helpers/github-merge.ts";

let project: TempProject;
let restacker: BranchRestacker;

beforeEach(async () => {
  project = await createTempProject();
  restacker = createGitRestacker({ repoDir: project.repoDir, gitEnv: project.gitEnv });
});
afterEach(() => {
  project.cleanup();
});

const branchOf = (ticket: number | string) => `factory/issue-${ticket}`;

/** Starts an issue branch the way the factory does: one empty base-record commit on the base tip. */
const startBranch = async (ticket: number | string, baseBranch: string): Promise<string> => {
  const sha = await project.remoteTip(baseBranch);
  await project.gitAsPerson(["fetch", "--quiet", "origin"]);
  const record = await project.gitAsPerson(
    ["commit-tree", `${sha}^{tree}`, "-p", sha],
    baseRecordMessage({ ticketId: String(ticket), branch: baseBranch, sha }),
  );
  await project.gitAsPerson(["push", "--quiet", "origin", `${record}:refs/heads/${branchOf(ticket)}`]);
  return record;
};

const inRemote = (args: readonly string[]) => git(args, { cwd: project.remoteDir, env: project.gitEnv });
const restack = (ticket: number | string, baseBranch: string, adoptUnrecorded = false) =>
  restacker.restack({ ticketId: String(ticket), branch: branchOf(ticket), baseBranch, adoptUnrecorded });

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
    const request = { ticketId: "2", branch: branchOf(2), baseBranch: branchOf(1), adoptUnrecorded: false };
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
    expect(parseBaseRecord(commits[1]?.message ?? "")).toEqual({ ticketId: "2", branch: branchOf(1), sha: parentTip });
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

  it("accepts a branch rebased with its record kept, and refreshes that record", async () => {
    await stackOfTwo();
    const trunk = await project.pushAsPerson("main", "one.txt", "one\n");
    await project.gitAsPerson(["fetch", "--quiet", "origin"]);
    await project.gitAsPerson(["checkout", "--quiet", "-B", "server-rebase", `origin/${branchOf(2)}`]);
    await project.gitAsPerson(["rebase", "--quiet", "--keep-empty", "--onto", "origin/main", `origin/${branchOf(1)}`]);
    await project.gitAsPerson(["push", "--quiet", "--force", "origin", `HEAD:${branchOf(2)}`]);

    expect(await restack(2, "main")).toMatchObject({ status: "restacked" });
    const commits = await project.remoteLog(branchOf(2), trunk);
    expect(commits).toHaveLength(2);
    expect(parseBaseRecord(commits[1]?.message ?? "")).toEqual({ ticketId: "2", branch: "main", sha: trunk });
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
      baseRecordMessage({ ticketId: "1", branch: "main", sha: tip }),
    );
    await project.gitAsPerson(["push", "--quiet", "origin", `${forged}:${branchOf(1)}`]);
    await project.pushAsPerson("main", "trunk.txt", "moved\n");

    expect(await restack(1, "main")).toMatchObject({ status: "refused", tip: forged });
  });
});

describe("a stack of prefixed tickets", { timeout: 60_000 }, () => {
  const stackOfPrefixed = async (): Promise<string> => {
    await startBranch("ENG-250", "main");
    await project.pushAsPerson(branchOf("ENG-250"), "one.txt", "one\n");
    await startBranch("ENG-251", branchOf("ENG-250"));
    return project.pushAsPerson(branchOf("ENG-251"), "two.txt", "two\n");
  };

  it("replays a child onto its moved parent and keeps the full ID in the marker", async () => {
    const childTip = await stackOfPrefixed();
    const parentTip = await project.pushAsPerson(branchOf("ENG-250"), "one.txt", "one, revised\n");

    const result = await restack("ENG-251", branchOf("ENG-250"));

    expect(result).toMatchObject({
      status: "restacked",
      oldTip: childTip,
      baseSha: parentTip,
      recoveryBranch: `factory/recovery/factory-issue-ENG-251/restack-${childTip.slice(0, 7)}`,
    });
    const commits = await project.remoteLog(branchOf("ENG-251"), parentTip);
    expect(commits.map((commit) => commit.subject)).toEqual(["Change two.txt by hand", "Start factory work on ENG-251"]);
    expect(parseBaseRecord(commits[1]?.message ?? "")).toEqual({ ticketId: "ENG-251", branch: branchOf("ENG-250"), sha: parentTip });
    expect(await restack("ENG-251", branchOf("ENG-250"))).toMatchObject({ status: "up-to-date" });
  });

  it("restores the marker after GitHub merged the parent and rebased the child", async () => {
    const publishedTip = await stackOfPrefixed();
    await git(["fetch", "--quiet", "origin"], { cwd: project.repoDir, env: project.gitEnv });
    await savePublishedHead({ cwd: project.repoDir, env: project.gitEnv, remote: "origin", branch: branchOf("ENG-251"), sha: publishedTip });
    const trunk = await mergeOnGitHub(project, branchOf("ENG-250"), "squash");
    await rebaseLikeGitHub(project, branchOf("ENG-251"), branchOf("ENG-250"), "main");

    expect(await restack("ENG-251", "main")).toMatchObject({ status: "restacked", baseSha: trunk });
    const commits = await project.remoteLog(branchOf("ENG-251"), trunk);
    expect(commits.map((commit) => commit.subject)).toEqual(["Change two.txt by hand", "Start factory work on ENG-251"]);
  });

  it.each(["251", "OPS-251"])("refuses a branch whose marker names ticket %s, which only shares the number", async (other) => {
    await startBranch(other, "main");
    const tip = await project.pushAsPerson(branchOf(other), "two.txt", "two\n");
    await project.gitAsPerson(["push", "--quiet", "origin", `${tip}:refs/heads/${branchOf("ENG-251")}`]);
    await project.pushAsPerson("main", "trunk.txt", "moved\n");

    const result = await restack("ENG-251", "main");
    expect(result).toMatchObject({ status: "refused", tip });
    expect(result.status === "refused" ? result.detail : "").toMatch(/no base record for this ticket/);
    expect(await project.remoteTip(branchOf("ENG-251"))).toBe(tip);
  });
});

describe("a branch GitHub rebased after its parent merged, which drops the base record", { timeout: 60_000 }, () => {
  const published = (issue: number) => `refs/sandcastle/published/${branchOf(issue)}`;
  const publish = async (issue: number): Promise<string> => {
    const head = await project.remoteTip(branchOf(issue));
    await git(["fetch", "--quiet", "origin"], { cwd: project.repoDir, env: project.gitEnv });
    await savePublishedHead({ cwd: project.repoDir, env: project.gitEnv, remote: "origin", branch: branchOf(issue), sha: head });
    return head;
  };
  const publishedStack = async (): Promise<string> => {
    await stackOfTwo();
    await publish(1);
    return publish(2);
  };
  const subjectsAfter = async (issue: number, base: string) =>
    (await project.remoteLog(branchOf(issue), base)).map((commit) => commit.subject);
  const expectRefused = async (result: Awaited<ReturnType<typeof restack>>, issue: number, tip: string, reason: RegExp) => {
    expect(result).toMatchObject({ status: "refused", tip });
    expect(result.status === "refused" ? result.detail : "").toMatch(reason);
    expect(await project.remoteTip(branchOf(issue))).toBe(tip);
  };
  /** Rewrites the tip of issue 2 the way a person with push access could. */
  const amend = async (args: readonly string[]): Promise<string> => {
    await project.gitAsPerson(["fetch", "--quiet", "origin"]);
    await project.gitAsPerson(["checkout", "--quiet", "-B", "amend", `origin/${branchOf(2)}`]);
    await project.gitAsPerson(["commit", "--quiet", "--amend", "--allow-empty", ...args]);
    await project.gitAsPerson(["push", "--quiet", "--force", "origin", `HEAD:${branchOf(2)}`]);
    return project.remoteTip(branchOf(2));
  };

  it.each(["merge", "squash", "rebase"] as const)("restores the record after a %s merge, from a clone that never saw the old head", async (method) => {
    const publishedTip = await publishedStack();
    const trunk = await mergeOnGitHub(project, branchOf(1), method);
    const rebased = await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
    expect(await subjectsAfter(2, trunk)).toEqual(["Change two.txt by hand"]);
    const fresh = join(project.root, "fresh");
    await git(["clone", "--quiet", "--no-checkout", `file://${project.remoteDir}`, fresh], { cwd: project.root, env: project.gitEnv });
    const moves: unknown[] = [];

    const result = await createGitRestacker({ repoDir: fresh, gitEnv: project.gitEnv }).restack({
      ticketId: "2", branch: branchOf(2), baseBranch: "main", adoptUnrecorded: false,
      beforePush: (move) => { moves.push(move); return Promise.resolve(); },
    });

    const newTip = await project.remoteTip(branchOf(2));
    expect(result).toMatchObject({ status: "restacked", oldTip: rebased, newTip, baseSha: trunk });
    expect(moves).toEqual([{ oldTip: rebased, newTip, publishedTip }]);
    const commits = await project.remoteLog(branchOf(2), trunk);
    expect(commits.map((commit) => commit.subject)).toEqual(["Change two.txt by hand", "Start factory work on #2"]);
    expect(parseBaseRecord(commits[1]?.message ?? "")).toEqual({ ticketId: "2", branch: "main", sha: trunk });
    if (result.status !== "restacked") throw new Error("expected a restack");
    expect(await project.remoteTip(result.recoveryBranch)).toBe(rebased);
    // The moved commits are now the last published ones, so the next merge below can be verified too.
    expect(await inRemote(["rev-parse", published(2)])).toBe(newTip);
  });

  it("only reports that the branch has to move when it may only read", async () => {
    await publishedStack();
    await mergeOnGitHub(project, branchOf(1), "squash");
    await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
    const refs = await inRemote(["for-each-ref"]);
    const reader = createGitRestacker({ repoDir: project.repoDir, gitEnv: project.gitEnv, readOnly: true });

    expect(await reader.restack({ ticketId: "2", branch: branchOf(2), baseBranch: "main", adoptUnrecorded: false })).toMatchObject({ status: "failed" });
    expect(await inRemote(["for-each-ref"])).toBe(refs);
  });

  it("carries a stack of three on, where the top PR sits on the middle one as GitHub left it", async () => {
    await stackOfTwo();
    await startBranch(3, branchOf(2));
    await project.pushAsPerson(branchOf(3), "three.txt", "three\n");
    for (const issue of [1, 2, 3]) await publish(issue);
    const oldMiddle = await project.remoteTip(branchOf(2));
    const trunk = await mergeOnGitHub(project, branchOf(1), "squash");
    await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
    await rebaseLikeGitHub(project, branchOf(3), oldMiddle, branchOf(2));

    expect(await restack(2, "main")).toMatchObject({ status: "restacked", baseSha: trunk });
    expect(await restack(3, branchOf(2))).toMatchObject({ status: "restacked", baseSha: await project.remoteTip(branchOf(2)) });
    expect(await subjectsAfter(3, trunk)).toEqual([
      "Change three.txt by hand", "Start factory work on #3", "Change two.txt by hand", "Start factory work on #2",
    ]);
  });

  it("accepts published commits that were empty, which GitHub drops as well", async () => {
    await stackOfTwo();
    await project.gitAsPerson(["commit", "--quiet", "--allow-empty", "-m", "Note"]);
    await project.gitAsPerson(["push", "--quiet", "origin", `HEAD:${branchOf(2)}`]);
    await publish(2);
    await mergeOnGitHub(project, branchOf(1), "squash");
    await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");

    expect(await restack(2, "main")).toMatchObject({ status: "restacked" });
  });

  it("refuses a person's extra commit, made before or after GitHub's rebase", async () => {
    await publishedStack();
    await mergeOnGitHub(project, branchOf(1), "squash");
    await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
    const tip = await project.pushAsPerson(branchOf(2), "extra.txt", "extra\n");
    await expectRefused(await restack(2, "main"), 2, tip, /not the commits the runner last published/);
  });

  it("refuses an extra commit even when it is empty", async () => {
    await publishedStack();
    await mergeOnGitHub(project, branchOf(1), "squash");
    await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
    await project.gitAsPerson(["commit", "--quiet", "--allow-empty", "-m", "Looks harmless"]);
    await project.gitAsPerson(["push", "--quiet", "origin", `HEAD:${branchOf(2)}`]);
    await expectRefused(await restack(2, "main"), 2, await project.remoteTip(branchOf(2)), /not the commits/);
  });

  it("refuses a whitespace-only change, a new message, and a new author", async () => {
    await publishedStack();
    await mergeOnGitHub(project, branchOf(1), "squash");
    const rebased = await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
    const reset = () => project.gitAsPerson(["push", "--quiet", "--force", "origin", `${rebased}:refs/heads/${branchOf(2)}`]);

    const reworded = await amend(["-m", "Another message"]);
    await expectRefused(await restack(2, "main"), 2, reworded, /not the commits/);
    await reset();
    const reauthored = await amend(["--no-edit", "--author=Someone <someone@example.invalid>"]);
    await expectRefused(await restack(2, "main"), 2, reauthored, /not the commits/);
    await reset();
    await project.gitAsPerson(["checkout", "--quiet", "-B", "space", rebased]);
    writeFileSync(join(project.personDir, "two.txt"), "  two\n");
    await project.gitAsPerson(["commit", "--quiet", "--all", "--amend", "--no-edit"]);
    await project.gitAsPerson(["push", "--quiet", "--force", "origin", `HEAD:${branchOf(2)}`]);
    await expectRefused(await restack(2, "main"), 2, await project.remoteTip(branchOf(2)), /not the commits/);
  });

  describe("with the empty copy of a merge commit that \"Rebase stack\" adds", () => {
    /** Puts one more commit between main and issue 2's own commit. `args` go to `git commit`. */
    const withLeadingCommit = async (args: readonly string[], file?: string): Promise<string> => {
      const own = await project.remoteTip(branchOf(2));
      await project.gitAsPerson(["checkout", "--quiet", "-B", "lead", "origin/main"]);
      if (file !== undefined) {
        writeFileSync(join(project.personDir, file), "extra\n");
        await project.gitAsPerson(["add", file]);
      }
      await project.gitAsPerson(["commit", "--quiet", "--allow-empty", ...args]);
      await project.gitAsPerson(["cherry-pick", own]);
      await project.gitAsPerson(["push", "--quiet", "--force", "origin", `HEAD:${branchOf(2)}`]);
      return project.remoteTip(branchOf(2));
    };

    it("accepts it, and leaves the copy out of the restored branch", async () => {
      await publishedStack();
      const trunk = await mergeOnGitHub(project, branchOf(1), "merge");
      const rebased = await rebaseStackButton(project, branchOf(2), branchOf(1), "main", trunk);
      expect(await subjectsAfter(2, trunk)).toEqual(["Change two.txt by hand", `Merge ${branchOf(1)}`]);

      const result = await restack(2, "main");

      expect(result).toMatchObject({ status: "restacked", oldTip: rebased, baseSha: trunk });
      expect(await subjectsAfter(2, trunk)).toEqual(["Change two.txt by hand", "Start factory work on #2"]);
      if (result.status !== "restacked") throw new Error("expected a restack");
      expect(await project.remoteTip(result.recoveryBranch)).toBe(rebased);
    });

    it("accepts copies of two merges, when main moved on before the button was pressed", async () => {
      await publishedStack();
      const first = await mergeOnGitHub(project, branchOf(1), "merge");
      await project.gitAsPerson(["push", "--quiet", "origin", `${first}:refs/heads/unrelated`]);
      await project.pushAsPerson("unrelated", "other.txt", "other\n");
      const second = await mergeOnGitHub(project, "unrelated", "merge");
      await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
      const own = await project.remoteTip(branchOf(2));
      await project.gitAsPerson(["checkout", "--quiet", "-B", "copies", "origin/main"]);
      for (const merge of [first, second]) await project.gitAsPerson(["commit", "--quiet", "--allow-empty", `--reuse-message=${merge}`]);
      await project.gitAsPerson(["cherry-pick", own]);
      await project.gitAsPerson(["push", "--quiet", "--force", "origin", `HEAD:${branchOf(2)}`]);

      expect(await restack(2, "main")).toMatchObject({ status: "restacked", baseSha: second });
    });

    it("carries a stack of three on when both upper branches got a copy", async () => {
      await stackOfTwo();
      await startBranch(3, branchOf(2));
      await project.pushAsPerson(branchOf(3), "three.txt", "three\n");
      for (const issue of [1, 2, 3]) await publish(issue);
      const oldMiddle = await project.remoteTip(branchOf(2));
      const trunk = await mergeOnGitHub(project, branchOf(1), "merge");
      await rebaseStackButton(project, branchOf(2), branchOf(1), "main", trunk);
      await rebaseStackButton(project, branchOf(3), oldMiddle, branchOf(2), trunk);

      expect(await restack(2, "main")).toMatchObject({ status: "restacked", baseSha: trunk });
      expect(await restack(3, branchOf(2))).toMatchObject({ status: "restacked" });
      expect(await subjectsAfter(3, trunk)).toEqual([
        "Change three.txt by hand", "Start factory work on #3", "Change two.txt by hand", "Start factory work on #2",
      ]);
    });

    it("refuses a copy that changes a file", async () => {
      await publishedStack();
      const trunk = await mergeOnGitHub(project, branchOf(1), "merge");
      await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
      const tip = await withLeadingCommit([`--reuse-message=${trunk}`], "extra.txt");
      await expectRefused(await restack(2, "main"), 2, tip, /not the commits/);
    });

    it.each([
      ["message", ["-m", "Merge something else"]],
      ["author", ["--author=Someone <someone@example.invalid>"]],
      ["date", ["--date=2001-02-03T04:05:06Z"]],
    ] as const)("refuses an empty commit whose %s is not that of the merge", async (_what, change) => {
      await publishedStack();
      const trunk = await mergeOnGitHub(project, branchOf(1), "merge");
      await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
      await project.gitAsPerson(["checkout", "--quiet", "-B", "copy", "origin/main"]);
      await project.gitAsPerson(["commit", "--quiet", "--allow-empty", `--reuse-message=${trunk}`]);
      await project.gitAsPerson(["commit", "--quiet", "--amend", "--allow-empty", "--no-edit", ...change]);
      const tip = await withLeadingCommit([`--reuse-message=${await project.gitAsPerson(["rev-parse", "copy"])}`]);
      await expectRefused(await restack(2, "main"), 2, tip, /not the commits/);
    });

    it("refuses an empty copy of a commit on main that is not a merge", async () => {
      await publishedStack();
      const trunk = await mergeOnGitHub(project, branchOf(1), "squash");
      await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
      const tip = await withLeadingCommit([`--reuse-message=${trunk}`]);
      await expectRefused(await restack(2, "main"), 2, tip, /not the commits/);
    });

    it("refuses a copy of a merge that main does not hold", async () => {
      await publishedStack();
      await mergeOnGitHub(project, branchOf(1), "squash");
      await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
      const start = (await project.gitAsPerson(["rev-parse", "origin/main~1"])).trim();
      await project.gitAsPerson(["checkout", "--quiet", "-B", "elsewhere", start]);
      await project.gitAsPerson(["merge", "--quiet", "--no-ff", "-m", "Merge elsewhere", `origin/${branchOf(1)}`]);
      const tip = await withLeadingCommit(["--reuse-message=elsewhere"]);
      await expectRefused(await restack(2, "main"), 2, tip, /not the commits/);
    });

    it("refuses a copy placed after the ticket's own commit, or one with no other commit", async () => {
      await publishedStack();
      const trunk = await mergeOnGitHub(project, branchOf(1), "merge");
      await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
      await project.gitAsPerson(["commit", "--quiet", "--allow-empty", `--reuse-message=${trunk}`]);
      await project.gitAsPerson(["push", "--quiet", "--force", "origin", `HEAD:${branchOf(2)}`]);
      await expectRefused(await restack(2, "main"), 2, await project.remoteTip(branchOf(2)), /not the commits/);

      await project.gitAsPerson(["checkout", "--quiet", "-B", "only", "origin/main"]);
      await project.gitAsPerson(["commit", "--quiet", "--allow-empty", `--reuse-message=${trunk}`]);
      await project.gitAsPerson(["push", "--quiet", "--force", "origin", `HEAD:${branchOf(2)}`]);
      await expectRefused(await restack(2, "main"), 2, await project.remoteTip(branchOf(2)), /not the commits/);
    });
  });

  it("refuses a branch that still holds its parent's commits", async () => {
    await publishedStack();
    const start = await project.remoteTip("main");
    await project.pushAsPerson("main", "other.txt", "other\n");
    // Only the records are dropped: the parent's commit moves along with the child's.
    const tip = await rebaseLikeGitHub(project, branchOf(2), start, "main");
    await expectRefused(await restack(2, "main"), 2, tip, /not the commits/);
  });

  it("refuses a rebased branch that does not sit on the current base", async () => {
    await publishedStack();
    await mergeOnGitHub(project, branchOf(1), "squash");
    const tip = await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
    await project.pushAsPerson("main", "later.txt", "later\n");
    await expectRefused(await restack(2, "main"), 2, tip, /not based on the current main/);
  });

  it("refuses a branch published before heads were saved, until a person hands it back", async () => {
    await stackOfTwo();
    await mergeOnGitHub(project, branchOf(1), "squash");
    const tip = await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");

    await expectRefused(await restack(2, "main"), 2, tip, /no saved copy/);
    expect(await restack(2, "main", true)).toMatchObject({ status: "restacked", oldTip: tip });
  });

  it("refuses when the saved head carries no record for this ticket", async () => {
    await stackOfTwo();
    await publish(1);
    const other = await project.remoteTip(branchOf(1));
    await project.gitAsPerson(["push", "--quiet", "origin", `${other}:${published(2)}`]);
    await mergeOnGitHub(project, branchOf(1), "squash");
    const tip = await rebaseLikeGitHub(project, branchOf(2), branchOf(1), "main");
    await expectRefused(await restack(2, "main"), 2, tip, /saved copy.*cannot be trusted/);
  });
});
