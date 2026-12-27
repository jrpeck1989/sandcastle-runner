import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  exportCandidateBundle,
  importAndPushCandidateBundle,
  unpackEngineerOrigin,
} from "../src/adapters/candidate-bundle.ts";
import { GIT_NO_AUTO_MAINTENANCE_CONFIG, git } from "../src/adapters/git.ts";
import { ORCHESTRATOR_GIT_FLAGS } from "../src/adapters/git-workspace.ts";
import { createTempProject } from "../src/adapters/temp-project.ts";

const tempDirs: string[] = [];
const makeTemp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const sh = (args: readonly string[], cwd: string): Promise<string> =>
  git(["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd });

const makeBaseRepo = async (root: string) => {
  const remote = join(root, "remote.git");
  const dev = join(root, "dev");
  await sh(["init", "--quiet", "--bare", "--initial-branch=main", remote], root);
  await sh(["clone", "--quiet", remote, dev], root);
  writeFileSync(join(dev, "README.md"), "# base\n");
  await sh(["add", "README.md"], dev);
  await sh(["commit", "--quiet", "-m", "initial commit"], dev);
  await sh(["push", "--quiet", "origin", "HEAD:refs/heads/main"], dev);
  const baseSha = await sh(["rev-parse", "HEAD"], dev);
  const baseBundlePath = join(root, "repo-base.bundle");
  await sh(["bundle", "create", baseBundlePath, "refs/heads/main"], dev);
  return { remote, dev, baseSha, baseBundlePath };
};

describe("candidate-bundle adapter", () => {
  it("unpacks base bundle, exports candidate bundle, verifies ancestry, and pushes non-force to remote", async () => {
    const root = makeTemp("sandcastle-bundle-ok-");
    const { remote, baseSha, baseBundlePath } = await makeBaseRepo(root);

    const engWork = join(root, "engineer-work");
    const unpacked = await unpackEngineerOrigin({
      workDir: engWork,
      baseBundlePath,
      baseBranch: "main",
      baseSha,
    });
    expect(unpacked.ok).toBe(true);
    if (!unpacked.ok) return;

    // Simulate commits pushed by gitWorkspace to the local bare origin
    await sh(["checkout", "--quiet", "-b", "factory/issue-19"], unpacked.repoDir);
    writeFileSync(join(unpacked.repoDir, "feature.txt"), "hello\n");
    await sh(["add", "feature.txt"], unpacked.repoDir);
    await sh(["commit", "--quiet", "-m", "Add feature"], unpacked.repoDir);
    await sh(["push", "--quiet", "origin", "HEAD:refs/heads/factory/issue-19"], unpacked.repoDir);
    const headSha = await sh(["rev-parse", "HEAD"], unpacked.repoDir);

    const candidateBundlePath = join(root, "candidate.bundle");
    const exported = await exportCandidateBundle({
      originDir: unpacked.originDir,
      branch: "factory/issue-19",
      bundlePath: candidateBundlePath,
    });
    expect(exported).toEqual({ ok: true, headSha });

    const pushed = await importAndPushCandidateBundle({
      bundlePath: candidateBundlePath,
      baseBundlePath,
      branch: "factory/issue-19",
      baseBranch: "main",
      baseSha,
      defaultBranch: "main",
      expectedHeadSha: headSha,
      remoteUrl: remote,
    });
    expect(pushed).toEqual({ ok: true, headSha });

    const remoteTip = await sh(["rev-parse", "refs/heads/factory/issue-19"], remote);
    expect(remoteTip).toBe(headSha);

    // Re-running push with the same commit is idempotent
    const pushedAgain = await importAndPushCandidateBundle({
      bundlePath: candidateBundlePath,
      baseBundlePath,
      branch: "factory/issue-19",
      baseBranch: "main",
      baseSha,
      defaultBranch: "main",
      expectedHeadSha: headSha,
      remoteUrl: remote,
    });
    expect(pushedAgain).toEqual({ ok: true, headSha });
    const savedHead = () => sh(["for-each-ref", "--format=%(refname) %(objectname)", "refs/sandcastle"], remote);
    expect(await savedHead()).toBe("");

    // Saving the head is asked for only with stacks, and a remote that refuses the ref does not undo the delivery.
    const withHead = {
      bundlePath: candidateBundlePath, baseBundlePath, branch: "factory/issue-19", baseBranch: "main", baseSha,
      defaultBranch: "main", expectedHeadSha: headSha, remoteUrl: remote, saveHead: true,
    };
    const hook = join(remote, "hooks", "update");
    writeFileSync(hook, '#!/bin/sh\ncase "$1" in refs/sandcastle/*) echo "refs refused" >&2; exit 1;; esac\n', { mode: 0o755 });
    const refused = await importAndPushCandidateBundle(withHead);
    expect(refused).toMatchObject({ ok: true, headSha });
    expect(refused.ok ? refused.saveHeadProblem : "").toContain("refs refused");
    rmSync(hook);
    expect(await importAndPushCandidateBundle(withHead)).toEqual({ ok: true, headSha });
    expect(await savedHead()).toBe(`refs/sandcastle/published/factory/issue-19 ${headSha}`);
  }, 30_000);

  it("refuses a candidate bundle whose head does not descend from the planned base commit", async () => {
    const root = makeTemp("sandcastle-bundle-unrelated-");
    const { remote, baseSha, baseBundlePath } = await makeBaseRepo(root);

    // Build an unrelated orphan repository with a branch named factory/issue-19
    const rogue = join(root, "rogue");
    await sh(["init", "--quiet", "--initial-branch=factory/issue-19", rogue], root);
    writeFileSync(join(rogue, "evil.txt"), "unrelated history\n");
    await sh(["add", "evil.txt"], rogue);
    await sh(["commit", "--quiet", "-m", "Unrelated root commit"], rogue);
    const rogueHead = await sh(["rev-parse", "HEAD"], rogue);
    const rogueBundle = join(root, "rogue.bundle");
    await sh(["bundle", "create", rogueBundle, "refs/heads/factory/issue-19"], rogue);

    const res = await importAndPushCandidateBundle({
      bundlePath: rogueBundle,
      baseBundlePath,
      branch: "factory/issue-19",
      baseBranch: "main",
      baseSha,
      defaultBranch: "main",
      expectedHeadSha: rogueHead,
      remoteUrl: remote,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("ancestry-invalid");

    // Confirm nothing was pushed to the remote!
    const refs = await sh(["for-each-ref", "refs/heads/factory/issue-19"], remote);
    expect(refs).toBe("");
  }, 30_000);

  it("refuses a history-replacement merge where base is only the second parent", async () => {
    const root = makeTemp("sandcastle-bundle-merge-forge-");
    const { remote, dev, baseSha, baseBundlePath } = await makeBaseRepo(root);

    // Create an orphan branch and merge main into it (so main is second parent, NOT first parent!)
    await sh(["checkout", "--quiet", "--orphan", "factory/issue-19"], dev);
    await sh(["rm", "-rf", "--quiet", "."], dev);
    writeFileSync(join(dev, "forged.txt"), "forged root\n");
    await sh(["add", "forged.txt"], dev);
    await sh(["commit", "--quiet", "-m", "Forged root"], dev);
    await sh(["merge", "--quiet", "--no-ff", "--allow-unrelated-histories", "--no-edit", baseSha], dev);
    const forgedHead = await sh(["rev-parse", "HEAD"], dev);
    const forgedBundle = join(root, "forged.bundle");
    await sh(["bundle", "create", forgedBundle, "refs/heads/factory/issue-19"], dev);

    const res = await importAndPushCandidateBundle({
      bundlePath: forgedBundle,
      baseBundlePath,
      branch: "factory/issue-19",
      baseBranch: "main",
      baseSha,
      defaultBranch: "main",
      expectedHeadSha: forgedHead,
      remoteUrl: remote,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("ancestry-invalid");
  }, 30_000);

  it("refuses non-fast-forward push without force when the remote issue branch diverged", async () => {
    const root = makeTemp("sandcastle-bundle-nonff-");
    const { remote, dev, baseSha, baseBundlePath } = await makeBaseRepo(root);

    // Push a different commit to refs/heads/factory/issue-19 on remote
    await sh(["checkout", "--quiet", "-b", "factory/issue-19"], dev);
    writeFileSync(join(dev, "existing.txt"), "human edit\n");
    await sh(["add", "existing.txt"], dev);
    await sh(["commit", "--quiet", "-m", "Human commit on issue branch"], dev);
    await sh(["push", "--quiet", "origin", "HEAD:refs/heads/factory/issue-19"], dev);
    const existingRemoteTip = await sh(["rev-parse", "HEAD"], dev);

    // Candidate bundle descends cleanly from baseSha, but diverges from existingRemoteTip
    await sh(["checkout", "--quiet", "-B", "factory/issue-19", baseSha], dev);
    writeFileSync(join(dev, "agent.txt"), "agent commit\n");
    await sh(["add", "agent.txt"], dev);
    await sh(["commit", "--quiet", "-m", "Agent commit"], dev);
    const candidateHead = await sh(["rev-parse", "HEAD"], dev);
    const candidateBundle = join(root, "candidate.bundle");
    await sh(["bundle", "create", candidateBundle, "refs/heads/factory/issue-19"], dev);

    const res = await importAndPushCandidateBundle({
      bundlePath: candidateBundle,
      baseBundlePath,
      branch: "factory/issue-19",
      baseBranch: "main",
      baseSha,
      defaultBranch: "main",
      expectedHeadSha: candidateHead,
      remoteUrl: remote,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("push-rejected");

    // Remote tip must remain completely untouched
    expect(await sh(["rev-parse", "refs/heads/factory/issue-19"], remote)).toBe(existingRemoteTip);
  }, 30_000);

  it("refuses push with base-drift when the planned remote base branch has been deleted", async () => {
    const root = makeTemp("sandcastle-bundle-deleted-base-");
    const { remote, dev, baseSha, baseBundlePath } = await makeBaseRepo(root);

    // Create a stacked base branch, build a candidate off it, then delete the base branch on remote
    await sh(["checkout", "--quiet", "-b", "factory/issue-1"], dev);
    writeFileSync(join(dev, "parent.txt"), "parent\n");
    await sh(["add", "parent.txt"], dev);
    await sh(["commit", "--quiet", "-m", "Parent commit"], dev);
    await sh(["push", "--quiet", "origin", "HEAD:refs/heads/factory/issue-1"], dev);
    const stackedBaseSha = await sh(["rev-parse", "HEAD"], dev);

    await sh(["checkout", "--quiet", "-b", "factory/issue-19"], dev);
    writeFileSync(join(dev, "child.txt"), "child\n");
    await sh(["add", "child.txt"], dev);
    await sh(["commit", "--quiet", "-m", "Child commit"], dev);
    const candidateHead = await sh(["rev-parse", "HEAD"], dev);
    const candidateBundle = join(root, "candidate.bundle");
    await sh(["bundle", "create", candidateBundle, "refs/heads/factory/issue-19"], dev);

    // Delete the remote stacked base branch before Publish pushes
    await sh(["push", "--quiet", "origin", ":refs/heads/factory/issue-1"], dev);
    expect(baseSha).not.toBe(stackedBaseSha);
    expect(baseBundlePath).toBeTruthy();

    const res = await importAndPushCandidateBundle({
      bundlePath: candidateBundle,
      branch: "factory/issue-19",
      baseBranch: "factory/issue-1",
      baseSha: stackedBaseSha,
      defaultBranch: "main",
      expectedHeadSha: candidateHead,
      remoteUrl: remote,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("base-drift");
    expect(await sh(["for-each-ref", "refs/heads/factory/issue-19"], remote)).toBe("");
  }, 30_000);

  it("disables automatic git maintenance and GC on orchestrator flags and disposable repos", async () => {
    for (const [key, value] of GIT_NO_AUTO_MAINTENANCE_CONFIG) {
      expect(ORCHESTRATOR_GIT_FLAGS).toContain(`${key}=${value}`);
    }

    const root = makeTemp("sandcastle-bundle-no-gc-");
    const { dev, baseSha, baseBundlePath } = await makeBaseRepo(root);

    await sh(["checkout", "--quiet", "-b", "factory/issue-19"], dev);
    writeFileSync(join(dev, "work.txt"), "candidate commit\n");
    await sh(["add", "work.txt"], dev);
    await sh(["commit", "--quiet", "-m", "Add candidate work"], dev);
    const headSha = await sh(["rev-parse", "HEAD"], dev);
    const candidateBundlePath = join(root, "candidate.bundle");
    await sh(["bundle", "create", candidateBundlePath, "refs/heads/factory/issue-19"], dev);

    // Force an aggressive global git config that triggers detached background GC on 2 packs.
    const xdgDir = join(root, "xdg");
    mkdirSync(join(xdgDir, "git"), { recursive: true });
    writeFileSync(
      join(xdgDir, "git", "config"),
      [
        "[maintenance]",
        "\tauto = true",
        "\tautoDetach = true",
        "[gc]",
        "\tauto = 1",
        "\tautoPackLimit = 1",
        "\tautoDetach = true",
        "[receive]",
        "\tautogc = true",
        "",
      ].join("\n"),
    );

    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdgDir;
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const unpacked = await unpackEngineerOrigin({
          workDir: join(root, `engineer-${String(attempt)}`),
          baseBundlePath,
          baseBranch: "main",
          baseSha,
          candidateBundlePath,
          branch: "factory/issue-19",
          expectedHeadSha: headSha,
        });
        expect(unpacked.ok, unpacked.ok ? "" : unpacked.reason).toBe(true);
        if (!unpacked.ok) return;

        // Both base and candidate bundles stay unpacked without background GC repacking them mid-clone.
        const packs = readdirSync(join(unpacked.originDir, "objects", "pack")).filter((name) => name.endsWith(".pack"));
        expect(packs.length).toBeGreaterThanOrEqual(2);

        if (attempt === 0) {
          for (const repo of [unpacked.originDir, unpacked.repoDir]) {
            for (const [key, value] of GIT_NO_AUTO_MAINTENANCE_CONFIG) {
              expect(await sh(["config", "--local", "--get", key], repo)).toBe(value);
            }
          }
        }
      }
    } finally {
      if (prevXdg === undefined) Reflect.deleteProperty(process.env, "XDG_CONFIG_HOME");
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }

    const project = await createTempProject();
    tempDirs.push(project.root);
    for (const repo of [project.remoteDir, project.personDir, project.repoDir]) {
      for (const [key, value] of GIT_NO_AUTO_MAINTENANCE_CONFIG) {
        expect(await sh(["config", "--local", "--get", key], repo)).toBe(value);
      }
    }
  }, 30_000);
});
