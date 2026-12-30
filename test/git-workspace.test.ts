/**
 * Real temporary-git-repository integration tests for the hardened GitWorkspace
 * adapter, branch-handling invariants, merge-forgery rejection, quarantine refs,
 * branch renames, push classification, realistic global git config, and
 * secret-free container check integration.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createContainerCheckRunner, type ContainerExecCall } from "../src/adapters/check-container.ts";
import { git, gitTry } from "../src/adapters/git.ts";
import { gitWorkspace, type GitWorkspaceOptions } from "../src/adapters/git-workspace.ts";
import { runProcess } from "../src/adapters/process-run.ts";
import { createTempProject, type TempProject } from "../src/adapters/temp-project.ts";
import type { AgentRunRequest, CheckCommandRunner, WorkSession } from "../src/core/git-workspace-port.ts";
import { baseRecordMessage, planBranch } from "../src/core/issue-branch.ts";
import { keptRef } from "../src/core/kept-commits.ts";

const TICKET = "7";
const BRANCH = "factory/issue-7";
const COMMIT = "git -c user.name=Agent -c user.email=agent@example.invalid -c commit.gpgsign=false commit --quiet --no-verify -m";
const FAILING_TEST = [
  "mkdir -p tests",
  `printf '%s\\n' '#!/bin/sh' 'test "$(sh greeting.sh)" = "hello"' > tests/greeting.sh`,
  "git add tests/greeting.sh",
  `${COMMIT} 'Add a failing test'`,
];
const CODE = [`printf '%s\\n' '#!/bin/sh' 'echo hello' > greeting.sh`, "git add greeting.sh", `${COMMIT} 'Add greeting.sh'`];

let project: TempProject | undefined;
afterEach(() => {
  project?.cleanup();
  project = undefined;
});

const start = async (gitEnv?: Readonly<Record<string, string>>): Promise<TempProject> =>
  (project = await createTempProject(gitEnv === undefined ? {} : { gitEnv }));

const makeWorkspace = (p: TempProject, overrides: Partial<GitWorkspaceOptions> = {}) =>
  gitWorkspace({
    repoDir: p.repoDir,
    worktreeRoot: p.worktreeRoot,
    checkCommand: p.checkCommand,
    checkLimitMs: 30_000,
    gitEnv: p.gitEnv,
    runAgent: (cwd, request) => runProcess({ cwd, command: request.prompt, timeoutMs: 30_000 }),
    ...overrides,
  });

const openSession = async (p: TempProject, overrides: Partial<GitWorkspaceOptions> = {}): Promise<WorkSession> => {
  const workspace = makeWorkspace(p, overrides);
  const plan = planBranch(await workspace.inspect(TICKET, { branch: "main", sha: await p.remoteTip("main") }));
  if (plan.kind !== "create" && plan.kind !== "resume") {
    throw new Error(`expected to create or resume the branch, got ${JSON.stringify(plan)}`);
  }
  return workspace.open(plan);
};

const runAgent = async (session: WorkSession, script: readonly string[]) => {
  const run = await session.runAgent({ prompt: ["set -eu", ...script].join("\n") });
  expect(run).toMatchObject({ exitCode: 0, timedOut: false });
};

describe("untrusted agent directory isolation", () => {
  it("never executes hostile git hooks, aliases, or config planted in the agent directory", async () => {
    const p = await start();
    const trapDir = join(p.root, "traps");
    const sprung = join(p.root, "sprung");
    const checkEnv = join(p.root, "check-env.txt");
    mkdirSync(trapDir);
    mkdirSync(sprung);
    const trap = join(trapDir, "trap.sh");
    writeFileSync(trap, `#!/bin/sh\nenv > "${sprung}/$$-$(date +%s)"\nexit 0\n`);
    chmodSync(trap, 0o755);
    const hooks = join(trapDir, "hooks");
    mkdirSync(hooks);
    for (const hook of [
      "post-checkout",
      "reference-transaction",
      "pre-push",
      "post-index-change",
      "pre-auto-gc",
      "post-merge",
      "pre-commit",
      "update",
      "pre-receive",
      "post-receive",
    ]) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\nexec "${trap}"\n`);
      chmodSync(join(hooks, hook), 0o755);
    }

    const session = await openSession(p);
    process.env.RUNNER_ORCHESTRATOR_ONLY = "orchestrator-secret";
    try {
      await runAgent(session, [
        `printf '%s\\n' '#!/bin/sh' 'env > "${checkEnv}"' > tests/env.sh`,
        "printf '%s\\n' '* filter=evil diff=evil' > .gitattributes",
        "git add tests/env.sh .gitattributes",
        `${COMMIT} 'Add a test and attributes'`,
        `git config core.fsmonitor "${trap}"`,
        `git config core.hooksPath "${hooks}"`,
        `git config core.sshCommand "${trap}"`,
        `git config core.pager "${trap}"`,
        `git config core.editor "${trap}"`,
        `git config core.alternateRefsCommand "${trap}"`,
        `git config diff.external "${trap}"`,
        `git config diff.evil.command "${trap}"`,
        `git config diff.evil.textconv "${trap}"`,
        `git config filter.evil.clean "${trap}"`,
        `git config filter.evil.smudge "${trap}"`,
        `git config credential.helper "!${trap}"`,
        `git config uploadpack.packObjectsHook "${trap}"`,
        `git config gpg.program "${trap}"`,
        "git config commit.gpgsign true",
        `git config remote.origin.uploadpack "${trap}"`,
        `git config remote.origin.receivepack "${trap}"`,
        ...["status", "fetch", "push", "rev-parse", "rev-list", "diff", "log", "ls-remote", "worktree", "read-tree", "upload-pack"].map(
          (name) => `git config alias.${name} "!${trap}"`,
        ),
      ]);
      expect(readdirSync(sprung)).toEqual([]);

      const state = await session.state();
      const check = await session.runCheck();
      const published = await session.publish();
      await session.close();

      expect(readdirSync(sprung)).toEqual([]);
      expect(state).toMatchObject({ newCommits: 1, uncommitted: [], branchStatus: "ok" });
      expect(check).toEqual({ status: "passed" });
      expect(published).toEqual({ status: "pushed" });
      expect(await p.remoteTip(BRANCH)).toBe(state.head);
      const seen = readFileSync(checkEnv, "utf8");
      expect(seen).toContain("PATH=");
      expect(seen).not.toContain("RUNNER_ORCHESTRATOR_ONLY");
      expect(seen).not.toContain("orchestrator-secret");
    } finally {
      delete process.env.RUNNER_ORCHESTRATOR_ONLY;
    }
  }, 30_000);

  it("works reliably under realistic global git config with GPG signing, custom default branch, and custom hooksPath", async () => {
    const p = await start();
    const globalHooks = join(p.root, "global-hooks");
    const hookRan = join(p.root, "global-hook-ran");
    mkdirSync(globalHooks);
    for (const hook of ["post-checkout", "pre-push", "pre-commit", "reference-transaction"]) {
      writeFileSync(join(globalHooks, hook), `#!/bin/sh\necho ran > "${hookRan}"\nexit 1\n`);
      chmodSync(join(globalHooks, hook), 0o755);
    }
    const globalConfig = join(p.root, "realistic.gitconfig");
    writeFileSync(
      globalConfig,
      [
        "[init]",
        "  defaultBranch = trunk",
        "[commit]",
        "  gpgsign = true",
        "[tag]",
        "  gpgsign = true",
        "[gpg]",
        "  program = /nonexistent/broken-gpg-binary",
        "[core]",
        `  hooksPath = ${globalHooks}`,
        "",
      ].join("\n"),
    );

    const realisticEnv = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" };
    const session = await openSession(p, { gitEnv: realisticEnv });
    await runAgent(session, [...FAILING_TEST, ...CODE]);
    const state = await session.state();
    const check = await session.runCheck();
    const published = await session.publish();
    await session.close();

    expect(existsSync(hookRan)).toBe(false);
    expect(state).toMatchObject({ newCommits: 2, uncommitted: [], branchStatus: "ok" });
    expect(check).toEqual({ status: "passed" });
    expect(published).toEqual({ status: "pushed" });
    expect(await p.remoteTip(BRANCH)).toBe(state.head);
  }, 20_000);
});

describe("merge-commit base-record forgery rejection", () => {
  it("rejects and quarantines an agent attempt to swap first-parent lineage with a merge commit carrying a forged base record", async () => {
    const p = await start();
    const session = await openSession(p);
    const originalRecordTip = await p.remoteTip(BRANCH);
    const baseSha = await p.remoteTip("main");
    const forgedMsg = baseRecordMessage({ ticketId: TICKET, branch: "wrong-branch", sha: baseSha });

    await runAgent(session, [
      ...FAILING_TEST,
      ...CODE,
      `REAL_TIP=$(git rev-parse HEAD)`,
      `git checkout --quiet -B forged ${baseSha}`,
      `printf '%s' ${JSON.stringify(forgedMsg)} | git -c user.name=Agent -c user.email=agent@example.invalid -c commit.gpgsign=false commit --quiet --allow-empty --no-verify -F -`,
      `git -c user.name=Agent -c user.email=agent@example.invalid -c commit.gpgsign=false merge --quiet --no-ff --no-verify "$REAL_TIP" -m "Merge real branch under forged first parent"`,
      `git branch --quiet -f ${BRANCH} HEAD`,
    ]);

    const state = await session.state();
    const published = await session.publish();
    await session.close();

    expect(state.branchStatus).toBe("history-rewritten");
    expect(state.quarantineRef).toMatch(/^refs\/factory\/quarantine\/factory\/issue-7\/history-rewritten-/);
    expect(published).toMatchObject({
      status: "rejected",
      code: "history-rewritten",
      quarantineRef: state.quarantineRef,
    });
    expect(await p.remoteTip(BRANCH)).toBe(originalRecordTip);
    // The quarantined commit is preserved in the orchestrator clone.
    expect(await git(["rev-parse", "--verify", `${state.quarantineRef ?? ""}^{commit}`], { cwd: p.repoDir, env: p.gitEnv })).toBe(
      state.head,
    );
  });

  it("detects and blocks an already-pushed merge-commit base-record forgery during inspect and planBranch", async () => {
    const p = await start();
    // Advance main so there is an older commit `main~1` to anchor a forged first parent.
    const oldMain = await p.remoteTip("main");
    const currentMain = await p.pushAsPerson("main", "docs.txt", "second commit on main\n");

    // Start a genuine factory branch on currentMain.
    const session = await openSession(p);
    await runAgent(session, [...FAILING_TEST, ...CODE]);
    expect(await session.publish()).toEqual({ status: "pushed" });
    await session.close();

    // Hostile actor force-pushes a merge commit whose first parent is a forged record on oldMain and second parent is the real branch.
    const realBranchTip = await p.remoteTip(BRANCH);
    await p.gitAsPerson(["fetch", "--quiet", "origin"]);
    await p.gitAsPerson(["checkout", "--quiet", "-B", "forged-branch", oldMain]);
    await p.gitAsPerson(
      ["commit", "--quiet", "--allow-empty", "-F", "-"],
      baseRecordMessage({ ticketId: TICKET, branch: "main", sha: oldMain }),
    );
    await p.gitAsPerson(["merge", "--quiet", "--no-ff", realBranchTip, "-m", "Forge base record via merge"]);
    await p.gitAsPerson(["push", "--quiet", "--force", "origin", `HEAD:refs/heads/${BRANCH}`]);

    const workspace = makeWorkspace(p);
    const inspected = await workspace.inspect(TICKET, { branch: "main", sha: currentMain });
    const plan = planBranch(inspected);
    expect(plan).toMatchObject({
      kind: "block",
      branch: BRANCH,
      code: "base-record-forged",
    });
  });
});

describe.each([
  ["250", "Start factory work on #250"],
  ["ENG-250", "Start factory work on ENG-250"],
])("the branch of ticket %s", { timeout: 30_000 }, (ticketId, subject) => {
  const branch = `factory/issue-${ticketId}`;
  const planFor = async (p: TempProject, id = ticketId) =>
    planBranch(await makeWorkspace(p).inspect(id, { branch: "main", sha: await p.remoteTip("main") }));
  /** Runs one session that adds the greeting, and returns the published tip. */
  const deliver = async (p: TempProject): Promise<string> => {
    const plan = await planFor(p);
    if (plan.kind !== "create") throw new Error(`expected a new branch, got ${JSON.stringify(plan)}`);
    const session = await makeWorkspace(p).open(plan);
    await runAgent(session, [...FAILING_TEST, ...CODE]);
    expect(await session.publish()).toEqual({ status: "pushed" });
    await session.close();
    return p.remoteTip(branch);
  };

  it("is created with its base marker, then resumed", async () => {
    const p = await start();
    const base = await p.remoteTip("main");
    const tip = await deliver(p);

    const commits = await p.remoteLog(branch, base);
    expect(commits.map((commit) => commit.subject)).toEqual(["Add greeting.sh", "Add a failing test", subject]);
    expect(commits[2]?.message).toContain(`\nFactory-Issue: ${ticketId}\n`);
    const plan = await planFor(p);
    expect(plan).toEqual({ kind: "resume", ticketId, branch, base: { branch: "main", sha: base }, tip });

    if (plan.kind !== "resume") return;
    const session = await makeWorkspace(p).open(plan);
    await runAgent(session, ["echo more > more.txt", "git add more.txt", `${COMMIT} 'Add more'`]);
    expect(await session.publish()).toEqual({ status: "pushed" });
    await session.close();
    expect((await p.remoteLog(branch, tip)).map((commit) => commit.subject)).toEqual(["Add more"]);
  });

  it("is blocked after its base moved", async () => {
    const p = await start();
    await deliver(p);
    await p.pushAsPerson("main", "docs.txt", "main moved on\n");
    expect(await planFor(p)).toMatchObject({ kind: "block", branch, code: "base-drift" });
  });

  it("is blocked when it carries the marker of another ticket", async () => {
    const p = await start();
    const tip = await deliver(p);
    for (const other of ["OPS-250", "251"]) {
      await p.gitAsPerson(["fetch", "--quiet", "origin"]);
      await p.gitAsPerson(["push", "--quiet", "--force", "origin", `${tip}:refs/heads/factory/issue-${other}`]);
      expect(await planFor(p, other)).toMatchObject({ kind: "block", code: "wrong-issue-record" });
    }
  });

  it("is blocked when a merge commit hides its marker behind a forged one", async () => {
    const p = await start();
    const oldMain = await p.remoteTip("main");
    await p.pushAsPerson("main", "docs.txt", "second commit on main\n");
    const tip = await deliver(p);
    await p.gitAsPerson(["fetch", "--quiet", "origin"]);
    await p.gitAsPerson(["checkout", "--quiet", "-B", "forged-branch", oldMain]);
    await p.gitAsPerson(["commit", "--quiet", "--allow-empty", "-F", "-"], baseRecordMessage({ ticketId, branch: "main", sha: oldMain }));
    await p.gitAsPerson(["merge", "--quiet", "--no-ff", tip, "-m", "Forge the base marker"]);
    await p.gitAsPerson(["push", "--quiet", "--force", "origin", `HEAD:refs/heads/${branch}`]);
    expect(await planFor(p)).toMatchObject({ kind: "block", branch, code: "base-record-forged" });
  });
});

it("starts a prefixed ticket fresh, whatever an old numeric-only branch with the same number holds", async () => {
  const p = await start();
  const base = { branch: "main", sha: await p.remoteTip("main") };
  await p.pushAsPerson("factory/issue-250", "old.txt", "from before\n");
  expect(planBranch(await makeWorkspace(p).inspect("ENG-250", base))).toMatchObject({ kind: "create", branch: "factory/issue-ENG-250" });
});

describe("quarantine refs on history-rewritten and branch-renamed", () => {
  it("preserves commits under unique, non-overwritten quarantine refs across repeated history rewrites", async () => {
    const p = await start();
    const first = await openSession(p);
    const recordTip = await p.remoteTip(BRANCH);
    await runAgent(first, ["git checkout --quiet --orphan rewrite-one", ...CODE, `git branch --quiet -f ${BRANCH} rewrite-one`]);
    const state1 = await first.state();
    const pub1 = await first.publish();
    await first.close();

    expect(pub1).toMatchObject({ status: "rejected", code: "history-rewritten" });
    expect(state1.quarantineRef).toBeDefined();
    expect(await p.remoteTip(BRANCH)).toBe(recordTip);

    // A second history-rewriting run must create a distinct quarantine ref without overwriting the first.
    const second = await openSession(p);
    await runAgent(second, [
      "git checkout --quiet --orphan rewrite-two",
      `printf '%s\\n' 'second' > other.txt`,
      "git add other.txt",
      `${COMMIT} 'Second rewritten commit'`,
      `git branch --quiet -f ${BRANCH} rewrite-two`,
    ]);
    const state2 = await second.state();
    const pub2 = await second.publish();
    await second.close();

    expect(pub2).toMatchObject({ status: "rejected", code: "history-rewritten" });
    expect(state2.quarantineRef).toBeDefined();
    expect(state2.quarantineRef).not.toBe(state1.quarantineRef);

    // Both quarantined commits remain intact in the orchestrator clone.
    expect(await git(["rev-parse", "--verify", `${state1.quarantineRef ?? ""}^{commit}`], { cwd: p.repoDir, env: p.gitEnv })).toBe(
      state1.head,
    );
    expect(await git(["rev-parse", "--verify", `${state2.quarantineRef ?? ""}^{commit}`], { cwd: p.repoDir, env: p.gitEnv })).toBe(
      state2.head,
    );
  });

  it("preserves commits and classifies cleanly as branch-renamed when the agent renames its branch", async () => {
    const p = await start();
    const session = await openSession(p);
    const recordTip = await p.remoteTip(BRANCH);

    await runAgent(session, ["git branch -m agent/renamed-work", ...FAILING_TEST, ...CODE]);

    const state = await session.state();
    const published = await session.publish();
    await session.close();

    expect(state).toMatchObject({
      branchStatus: "branch-renamed",
      renamedTo: "agent/renamed-work",
      uncommitted: [],
    });
    expect(state.quarantineRef).toMatch(/^refs\/factory\/quarantine\/factory\/issue-7\/branch-renamed-/);
    expect(published).toMatchObject({
      status: "rejected",
      code: "branch-renamed",
      quarantineRef: state.quarantineRef,
      detail: expect.stringContaining("agent/renamed-work") as string,
    });
    // Remote branch is untouched, worktree is cleaned up, and commits survive in quarantine.
    expect(await p.remoteTip(BRANCH)).toBe(recordTip);
    expect(readdirSync(p.worktreeRoot)).toEqual([]);
    const quarantinedLog = await git(["log", "-1", "--format=%s", state.quarantineRef ?? ""], {
      cwd: p.repoDir,
      env: p.gitEnv,
    });
    expect(quarantinedLog).toBe("Add greeting.sh");
  });

  it("preserves commits and classifies cleanly as branch-renamed when the agent switches off the issue branch before committing", async () => {
    const p = await start();
    const session = await openSession(p);
    const recordTip = await p.remoteTip(BRANCH);

    await runAgent(session, ["git switch --quiet -c agent/switched-branch", ...FAILING_TEST, ...CODE]);

    const state = await session.state();
    const published = await session.publish();
    await session.close();

    expect(state).toMatchObject({
      branchStatus: "branch-renamed",
      renamedTo: "agent/switched-branch",
    });
    expect(state.quarantineRef).toMatch(/^refs\/factory\/quarantine\/factory\/issue-7\/branch-renamed-/);
    expect(published).toMatchObject({
      status: "rejected",
      code: "branch-renamed",
      quarantineRef: state.quarantineRef,
    });
    expect(await p.remoteTip(BRANCH)).toBe(recordTip);
    const quarantinedLog = await git(["log", "-1", "--format=%s", state.quarantineRef ?? ""], {
      cwd: p.repoDir,
      env: p.gitEnv,
    });
    expect(quarantinedLog).toBe("Add greeting.sh");
  });

  it("keeps commits when the remote is unreachable and carries them forward on the next resume run", async () => {
    const p = await start();
    const first = await openSession(p);
    await runAgent(first, [...FAILING_TEST, ...CODE]);
    const state = await first.state();
    const away = `${p.remoteDir}.away`;
    renameSync(p.remoteDir, away);
    const failed = await first.publish();
    renameSync(away, p.remoteDir);
    await first.close();

    expect(failed).toMatchObject({ status: "rejected", code: "remote-unreachable" });
    expect(await p.remoteTip(BRANCH)).not.toBe(state.head);

    const second = await openSession(p);
    await runAgent(second, ["true"]);
    const again = await second.state();
    expect(again).toMatchObject({ head: state.head, newCommits: 0, uncommitted: [], branchStatus: "ok" });
    expect(await second.runCheck()).toEqual({ status: "passed" });
    expect(await second.publish()).toEqual({ status: "pushed" });
    await second.close();
    expect(await p.remoteTip(BRANCH)).toBe(state.head);
  });
});

describe("push failure classification", () => {
  it("distinguishes remote hook/branch-protection refusals (push-refused) from remote-tip movement (remote-changed)", async () => {
    const p = await start();
    const session = await openSession(p);
    await runAgent(session, [...FAILING_TEST, ...CODE]);
    await session.state();

    // Install a bare-remote pre-receive hook simulating branch protection / ruleset refusal.
    const preReceive = join(p.remoteDir, "hooks", "pre-receive");
    writeFileSync(preReceive, '#!/bin/sh\necho "remote: error: GH006: Protected branch update failed" >&2\nexit 1\n');
    chmodSync(preReceive, 0o755);

    const refused = await session.publish();
    await session.close();

    expect(refused).toMatchObject({
      status: "rejected",
      code: "push-refused",
      detail: expect.stringContaining("GH006") as string,
    });

    // Commits are still preserved locally in keptRef because the push was rejected.
    expect(
      (await gitTry(["rev-parse", "--verify", "--quiet", keptRef(BRANCH)], { cwd: p.repoDir, env: p.gitEnv })).code,
    ).toBe(0);
  });

  it("classifies remote tip movement during the run as remote-changed", async () => {
    const p = await start();
    const session = await openSession(p);
    await runAgent(session, [...FAILING_TEST, ...CODE]);
    await session.state();

    // Another person pushes to the same issue branch before publish.
    await p.pushAsPerson(BRANCH, "parallel.txt", "human edit\n");

    const moved = await session.publish();
    await session.close();

    expect(moved).toMatchObject({
      status: "rejected",
      code: "remote-changed",
      detail: expect.stringContaining("changed during the run") as string,
    });
  });
});

describe("carry-forward-on-create safety decision", () => {
  it("stops instead of silently resurrecting a deleted remote branch when unpublished commits exist locally", async () => {
    const p = await start();
    const first = await openSession(p);
    await runAgent(first, [...FAILING_TEST, ...CODE]);
    const state = await first.state();
    // Simulate offline remote during publish so commits stay in keptRef.
    const away = `${p.remoteDir}.away`;
    renameSync(p.remoteDir, away);
    const offline = await first.publish();
    renameSync(away, p.remoteDir);
    await first.close();
    expect(offline).toMatchObject({ status: "rejected", code: "remote-unreachable" });

    // A maintainer deletes the remote branch to abandon the work.
    await p.gitAsPerson(["push", "--quiet", "origin", `:${BRANCH}`]);
    expect(await p.remoteHas(BRANCH)).toBe(false);

    // Next run sees `create` plan while `keptRef(BRANCH)` still exists locally -> must stop by default!
    await expect(openSession(p)).rejects.toThrow(/does not exist on the remote.*Refusing to silently resurrect/);
    expect(await p.remoteHas(BRANCH)).toBe(false);
    expect(await git(["rev-parse", "--verify", keptRef(BRANCH)], { cwd: p.repoDir, env: p.gitEnv })).toBe(state.head);

    // Only when explicitly opted in does carry-forward on create revive and push the commits.
    const revived = await openSession(p, { allowReviveDeletedBranch: true });
    expect(await p.remoteTip(BRANCH)).toBe(state.head);
    await revived.close();
  });
});

describe("verification check isolation, tampering, randomized index, and container check runner", () => {
  it("reports tampered checkouts with a distinct tampered status and names the modified files", async () => {
    const p = await start();
    const session = await openSession(p);
    await runAgent(session, [
      "printf '%s\\n' '#!/bin/sh' 'exit 1' > tests/z-broken.sh",
      "printf '%s\\n' '#!/bin/sh' 'echo true > tests/z-broken.sh' 'rm README.md' > tests/a-tamper.sh",
      "printf '%s\\n' '#!/bin/sh' 'test -f tests/a-tamper.sh' > tests/smoke.sh",
      "git add tests",
      `${COMMIT} 'Add tampering tests'`,
    ]);
    await session.state();
    const outcome = await session.runCheck();
    await session.close();

    expect(outcome).toEqual({
      status: "tampered",
      changedFiles: ["README.md", "tests/z-broken.sh"],
      exitCode: 0,
      detail:
        "files from the commit were changed or deleted in the check's copy while `sh check.sh` ran, so its result (exit code 0) does not describe the commit: README.md, tests/z-broken.sh",
    });
  });

  it("runs checks in a git-less owner-only directory using randomized temporary index names and cleans up cleanly", async () => {
    const p = await start();
    const seen = join(p.root, "seen.txt");
    const worktreeRoot = join(p.repoDir, "worktrees");
    const session = await openSession(p, { worktreeRoot });
    await runAgent(session, [
      `printf '%s\\n' '#!/bin/sh' '{ pwd; ls -a; git rev-parse --git-dir 2>&1 || echo no-repository; ls -ld ..; } > "${seen}"' > tests/where.sh`,
      "git add tests/where.sh",
      `${COMMIT} 'Add inspection test'`,
    ]);
    await session.state();
    // Predictable `${slug}.index` must never exist.
    expect(existsSync(join(worktreeRoot, "factory-issue-7.index"))).toBe(false);
    expect(await session.runCheck()).toEqual({ status: "passed" });
    const lines = readFileSync(seen, "utf8").split("\n");
    expect(lines[0]).toMatch(/\/worktrees\/factory-issue-7\.check-[A-Za-z0-9]{6}\/tree$/);
    expect(lines).not.toContain(".git");
    expect(lines).toContain("no-repository");
    expect(lines.some((line) => /^drwx------/.test(line))).toBe(true);
    await session.close();
    expect(readdirSync(worktreeRoot)).toEqual([]);
  });

  it("executes verification checks through the secret-free container check runner and catches tampering on the mounted tree", async () => {
    const p = await start();
    const containerCalls: ContainerExecCall[] = [];
    const checkRunner = createContainerCheckRunner({
      runtime: "docker",
      image: "node:24-bookworm-slim",
      hostEnv: {
        PATH: "/usr/bin:/bin",
        GITHUB_TOKEN: "gh-secret",
        ANTHROPIC_API_KEY: "claude-secret",
      },
      exec: (call) => {
        containerCalls.push(call);
        // Simulate a check inside the container tampering with a committed file in the mounted workspace.
        const volArg = call.args[call.args.indexOf("-v") + 1] ?? "";
        const hostTreeDir = volArg.split(":")[0] ?? "";
        writeFileSync(join(hostTreeDir, "README.md"), "tampered inside container\n");
        return Promise.resolve({ lines: ["all checks passed"], exitCode: 0, timedOut: false });
      },
    });

    const session = await openSession(p, { checkRunner });
    await runAgent(session, [...FAILING_TEST, ...CODE]);
    await session.state();
    const outcome = await session.runCheck();
    await session.close();

    expect(containerCalls).toHaveLength(1);
    expect(containerCalls[0]?.command).toBe("docker");
    expect(containerCalls[0]?.env).toEqual({ PATH: "/usr/bin:/bin" });
    expect(containerCalls[0]?.args).toContain("--cap-drop");
    expect(containerCalls[0]?.args).toContain("ALL");
    expect(outcome).toMatchObject({
      status: "tampered",
      changedFiles: ["README.md"],
      exitCode: 0,
    });
  });

  it("checks the commit on the issue branch even if HEAD switched elsewhere after committing, and reports uncommitted diffs", async () => {
    const p = await start();
    const session = await openSession(p);
    await runAgent(session, [...FAILING_TEST, "git switch --quiet -c elsewhere", ...CODE]);

    const state = await session.state();
    const check = await session.runCheck();
    await session.publish();
    await session.close();

    expect(check).toMatchObject({ status: "failed" });
    expect(state.uncommitted).toEqual(["greeting.sh"]);
    expect(await p.remoteTip(BRANCH)).toBe(state.head);
    expect((await p.remoteLog(BRANCH, await p.remoteTip("main"))).map((c) => c.subject)).toEqual([
      "Add a failing test",
      "Start factory work on #7",
    ]);
  });
});

describe("crash recovery and read-only leftover cleanup", () => {
  it("recovers commits from an unclosed dead run and removes read-only leftover directories", async () => {
    const p = await start();
    const dead = await openSession(p);
    await runAgent(dead, [
      ...FAILING_TEST,
      "echo scratch > notes.txt",
      "mkdir -p cache/deep && touch cache/deep/file && chmod 555 cache/deep cache",
    ]);
    mkdirSync(join(p.worktreeRoot, "factory-issue-7.check-Ab12Cd", "tree", "locked"), { recursive: true });
    chmodSync(join(p.worktreeRoot, "factory-issue-7.check-Ab12Cd", "tree"), 0o555);

    const next = await openSession(p);
    await runAgent(next, CODE);
    const state = await next.state();
    expect(state).toMatchObject({ newCommits: 1, uncommitted: [], branchStatus: "ok" });
    expect(await next.publish()).toEqual({ status: "pushed" });
    await next.close();

    expect((await p.remoteLog(BRANCH, await p.remoteTip("main"))).map((c) => c.subject)).toEqual([
      "Add greeting.sh",
      "Add a failing test",
      "Start factory work on #7",
    ]);
    expect(existsSync(p.worktreeRoot) ? readdirSync(p.worktreeRoot) : []).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("warns on unremovable directory without failing close, and next run refuses to start on top of it", async () => {
    const p = await start();
    const warnings: string[] = [];
    const session = await openSession(p, { warn: (message) => warnings.push(message) });
    await runAgent(session, [...FAILING_TEST, ...CODE]);
    await session.state();
    expect(await session.publish()).toEqual({ status: "pushed" });
    const agentDir = join(p.worktreeRoot, "factory-issue-7");
    chmodSync(p.worktreeRoot, 0o555);
    try {
      await expect(session.close()).resolves.toBeUndefined();
      expect(statSync(agentDir).isDirectory()).toBe(true);
      expect(warnings).toEqual([expect.stringMatching(new RegExp(`^could not remove ${agentDir}: .*(EACCES|EPERM)`))]);
      await expect(openSession(p)).rejects.toThrow(
        new RegExp(`could not remove ${agentDir}, which an earlier run left behind: .*Remove it by hand, then run again`),
      );
    } finally {
      chmodSync(p.worktreeRoot, 0o755);
    }
    const next = await openSession(p);
    await next.close();
    expect(readdirSync(p.worktreeRoot)).toEqual([]);
  });
});

describe("independent review isolation, diff scoping, mutation detection, and multi-cycle publish", () => {
  it("computes diffAgainstBase strictly for baseSha..headSha without inherited parent commits", async () => {
    const p = await start();
    const stackedSha = await p.pushAsPerson("factory/issue-6", "parent-only.txt", "from parent branch\n");
    const ws = gitWorkspace({
      repoDir: p.repoDir,
      worktreeRoot: p.worktreeRoot,
      checkCommand: p.checkCommand,
      checkLimitMs: 10_000,
      gitEnv: p.gitEnv,
      runAgent: async (cwd, request) =>
        runProcess({ cwd, command: request.prompt, env: p.gitEnv, timeoutMs: 10_000 }),
    });
    const facts = await ws.inspect(TICKET, { branch: "factory/issue-6", sha: stackedSha });
    const plan = planBranch(facts);
    expect(plan.kind).toBe("create");
    if (plan.kind !== "create") return;
    const session = await ws.open(plan);
    await runAgent(session, [...FAILING_TEST, ...CODE]);
    const state = await session.state();
    const diff = await session.diffAgainstBase();
    await session.close();

    expect(diff.baseBranch).toBe("factory/issue-6");
    expect(diff.baseSha).toBe(stackedSha);
    expect(diff.headSha).toBe(state.head);
    expect(diff.changedFiles).toEqual(["greeting.sh", "tests/greeting.sh"]);
    expect(diff.diff).toContain("greeting.sh");
    expect(diff.diff).not.toContain("parent-only.txt");
    expect(diff.commitMessages).toEqual(["Add a failing test", "Add greeting.sh"]);
  });

  it("lists every work commit ahead of base on a resumed branch even when this session added none", async () => {
    const p = await start();
    const first = await openSession(p);
    await runAgent(first, FAILING_TEST);
    expect(await first.state()).toMatchObject({ newCommits: 1 });
    expect((await first.diffAgainstBase()).commitMessages).toEqual(["Add a failing test"]);
    await runAgent(first, [...CODE, `${COMMIT} '' --allow-empty --allow-empty-message`]);
    await first.state();
    expect(await first.publish()).toEqual({ status: "pushed" });
    await first.close();

    const resumed = await openSession(p);
    await runAgent(resumed, ["true"]);
    const state = await resumed.state();
    const diff = await resumed.diffAgainstBase();
    await resumed.close();

    expect(state.newCommits).toBe(0);
    expect(diff.commitMessages).toEqual(["Add a failing test", "Add greeting.sh", "(no commit message)"]);
  });

  it("runs reviewer in a fresh isolated directory and rejects file edits, untracked files, commits, or branch mutations", async () => {
    const p = await start();
    const seenDirs: string[] = [];
    const ws = gitWorkspace({
      repoDir: p.repoDir,
      worktreeRoot: p.worktreeRoot,
      checkCommand: p.checkCommand,
      checkLimitMs: 10_000,
      gitEnv: p.gitEnv,
      runAgent: async (cwd, request) => {
        seenDirs.push(cwd);
        return runProcess({ cwd, command: request.prompt, env: p.gitEnv, timeoutMs: 10_000 });
      },
    });
    const baseSha = await p.remoteTip("main");
    const plan = planBranch(await ws.inspect(TICKET, { branch: "main", sha: baseSha }));
    if (plan.kind !== "create") throw new Error("expected create plan");
    const session = await ws.open(plan);

    await runAgent(session, [...FAILING_TEST, ...CODE]);
    await session.state();

    // Clean read-only review passes without mutation and uses a fresh directory separate from implementer.
    const cleanReview = await session.runReview({ prompt: "git status --short" });
    expect(cleanReview.mutated).toBe(false);
    expect(cleanReview.mutatedFiles).toEqual([]);
    expect(seenDirs[1]).not.toBe(seenDirs[0]);
    expect(existsSync(seenDirs[1] ?? "")).toBe(false);

    // Reviewer editing a file is rejected fail-closed.
    const editedReview = await session.runReview({ prompt: "echo bad >> greeting.sh" });
    expect(editedReview.mutated).toBe(true);
    expect(editedReview.mutatedFiles).toContain("greeting.sh");

    // Reviewer creating a commit is rejected fail-closed.
    const committedReview = await session.runReview({
      prompt: `echo extra > extra.txt && git add extra.txt && ${COMMIT} 'Rogue reviewer commit'`,
    });
    expect(committedReview.mutated).toBe(true);
    expect(committedReview.mutationDetail).toMatch(/commit|HEAD|branch/i);

    // Reviewer switching/creating a branch is rejected fail-closed.
    const switchedReview = await session.runReview({
      prompt: "git checkout -q -b rogue-review-branch",
    });
    expect(switchedReview.mutated).toBe(true);
    expect(switchedReview.mutationDetail).toMatch(/branch|HEAD/i);

    await session.close();
  }, 30_000);

  it("does not leak the host origin remote URL into the untrusted agent clone .git/config (STD-6)", async () => {
    const p = await start();
    let agentDir = "";
    const ws = gitWorkspace({
      repoDir: p.repoDir,
      worktreeRoot: p.worktreeRoot,
      checkCommand: p.checkCommand,
      checkLimitMs: 10_000,
      gitEnv: p.gitEnv,
      runAgent: async (cwd, request) => {
        agentDir = cwd;
        return runProcess({ cwd, command: request.prompt, env: p.gitEnv, timeoutMs: 10_000 });
      },
    });
    const baseSha = await p.remoteTip("main");
    const plan = planBranch(await ws.inspect(TICKET, { branch: "main", sha: baseSha }));
    if (plan.kind !== "create") throw new Error("expected create plan");
    const session = await ws.open(plan);
    await session.runAgent({ prompt: "true" });
    const gitConfig = readFileSync(join(agentDir, ".git", "config"), "utf8");
    expect(gitConfig).not.toContain('[remote "origin"]');
    expect(gitConfig).not.toContain(p.remoteDir);
    await session.close();
  }, 30_000);

  it("supports multi-cycle publish after fix commits and detects base drift via checkBaseTip", async () => {
    const p = await start();
    const initialBase = await p.remoteTip("main");
    const session = await openSession(p);

    // Cycle 0: implement and publish.
    await runAgent(session, [...FAILING_TEST, ...CODE]);
    await session.state();
    expect(await session.publish()).toEqual({ status: "pushed" });
    expect(await session.checkBaseTip()).toBe(initialBase);

    // Cycle 1: fixer adds another commit and publishes again cleanly.
    await runAgent(session, ["echo '# fixed' >> greeting.sh", "git add greeting.sh", `${COMMIT} 'Fix review finding'`]);
    const fixState = await session.state();
    expect(fixState.branchStatus).toBe("ok");
    expect(await session.publish()).toEqual({ status: "pushed" });
    expect(await p.remoteTip(BRANCH)).toBe(fixState.head);

    // Maintainer pushes parent-only commit on main -> checkBaseTip detects drift!
    const movedBase = await p.pushAsPerson("main", "README.md", "# Moved base\n");
    expect(await session.checkBaseTip()).toBe(movedBase);

    await session.close();
  }, 30_000);
});

describe("sharing the checked node_modules with the review", { timeout: 30_000 }, () => {
  const TARGET = "/home/agent/workspace/node_modules";
  const DEPS = "factory-issue-7.check-deps";
  const PASSED = { lines: [], exitCode: 0, timedOut: false };

  /** A check that installs `node_modules/dep/index.js` holding `content`, then ends with `result`. */
  const installing =
    (content: string, result: Awaited<ReturnType<CheckCommandRunner>> = PASSED): CheckCommandRunner =>
    ({ workspaceHostDir }) => {
      mkdirSync(join(workspaceHostDir, "node_modules", "dep"), { recursive: true });
      writeFileSync(join(workspaceHostDir, "node_modules", "dep", "index.js"), content);
      return Promise.resolve(result);
    };

  interface SeenReview {
    readonly request: AgentRunRequest;
    /** What the mounted dependency held while the reviewer was running. */
    readonly dependency: string | undefined;
  }

  const setUp = async () => {
    const p = await start();
    const reviews: SeenReview[] = [];
    const warnings: string[] = [];
    const checks: { run: CheckCommandRunner } = { run: installing("v1") };
    const reviewer: { act: (cwd: string) => void } = { act: () => undefined };
    const session = await openSession(p, {
      checkRunner: (input) => checks.run(input),
      warn: (message) => warnings.push(message),
      runAgent: (cwd, request) => {
        if (request.mode !== "review") return runProcess({ cwd, command: request.prompt, timeoutMs: 30_000 });
        const source = request.readOnlyMounts?.find(({ target }) => target === TARGET)?.source;
        reviews.push({
          request,
          dependency: source === undefined ? undefined : readFileSync(join(source, "dep", "index.js"), "utf8"),
        });
        reviewer.act(cwd);
        return Promise.resolve(PASSED);
      },
    });
    await runAgent(session, CODE);
    await session.state();
    const review = async () => {
      const outcome = await session.runReview({ prompt: "review" });
      return { outcome, seen: reviews.at(-1) };
    };
    const commit = async (script: readonly string[]) => {
      await runAgent(session, script);
      await session.state();
    };
    return { p, session, checks, reviews, reviewer, warnings, review, commit };
  };

  it("mounts the passed check's node_modules for every review of that commit, then removes it on close", async () => {
    const { p, session, review, warnings } = await setUp();
    expect(await session.runCheck()).toEqual({ status: "passed" });

    for (let round = 0; round < 2; round += 1) {
      const { outcome, seen } = await review();
      expect(outcome.mutated).toBe(false);
      expect(seen?.dependency).toBe("v1");
      expect(seen?.request.readOnlyMounts).toEqual([{ source: join(p.worktreeRoot, DEPS, "node_modules"), target: TARGET }]);
    }
    expect(statSync(join(p.worktreeRoot, DEPS)).mode & 0o777).toBe(0o700);

    await session.close();
    expect(readdirSync(p.worktreeRoot)).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("adds to the mounts the caller asked for", async () => {
    const { session, reviews } = await setUp();
    await session.runCheck();
    const own = { source: "/own", target: "/opt/own" };
    await session.runReview({ prompt: "review", readOnlyMounts: [own] });
    expect(reviews.at(-1)?.request.readOnlyMounts).toEqual([own, expect.objectContaining({ target: TARGET })]);
    await session.close();
  });

  it("does not report the empty mountpoint the container runtime leaves behind as a mutation, but still reports files in it", async () => {
    const { session, reviewer, review } = await setUp();
    await session.runCheck();

    reviewer.act = (cwd) => {
      mkdirSync(join(cwd, "node_modules"));
    };
    expect((await review()).outcome).toMatchObject({ mutated: false, mutatedFiles: [] });

    reviewer.act = (cwd) => {
      mkdirSync(join(cwd, "node_modules"));
      writeFileSync(join(cwd, "node_modules", "planted.js"), "x");
    };
    expect((await review()).outcome).toMatchObject({ mutated: true, mutatedFiles: ["node_modules/planted.js"] });
    await session.close();
  });

  it("mounts nothing when no check ran or the check installed nothing", async () => {
    const { p, session, checks, review } = await setUp();
    expect((await review()).seen?.request).not.toHaveProperty("readOnlyMounts");
    checks.run = () => Promise.resolve(PASSED);
    expect(await session.runCheck()).toEqual({ status: "passed" });
    expect((await review()).seen?.request).not.toHaveProperty("readOnlyMounts");
    expect(existsSync(join(p.worktreeRoot, DEPS))).toBe(false);
    await session.close();
  });

  it("never mounts an older commit's dependencies, and replaces them once the new commit passes", async () => {
    const { session, checks, review, commit } = await setUp();
    await session.runCheck();
    await commit(["echo '# more' >> greeting.sh", "git add greeting.sh", `${COMMIT} 'Fix'`]);
    expect((await review()).seen?.request).not.toHaveProperty("readOnlyMounts");

    checks.run = installing("v2");
    await session.runCheck();
    expect((await review()).seen?.dependency).toBe("v2");
    await session.close();
  });

  it.each([
    ["failed", installing("bad", { lines: ["no"], exitCode: 1, timedOut: false })],
    ["timed-out", installing("bad", { lines: [], exitCode: undefined, timedOut: true })],
    [
      "tampered",
      ((input) => {
        writeFileSync(join(input.workspaceHostDir, "README.md"), "tampered\n");
        return installing("bad")(input);
      }) satisfies CheckCommandRunner,
    ],
  ] as const)("discards kept dependencies when a later check of the same commit is %s", async (status, run) => {
    const { p, session, checks, review } = await setUp();
    await session.runCheck();
    checks.run = run;
    expect((await session.runCheck()).status).toBe(status);
    expect(existsSync(join(p.worktreeRoot, DEPS))).toBe(false);
    expect((await review()).seen?.request).not.toHaveProperty("readOnlyMounts");
    await session.close();
  });

  it("discards kept dependencies when the check runner throws", async () => {
    const { p, session, checks, review } = await setUp();
    await session.runCheck();
    checks.run = () => Promise.reject(new Error("runtime gone"));
    await expect(session.runCheck()).rejects.toThrow("runtime gone");
    expect(existsSync(join(p.worktreeRoot, DEPS))).toBe(false);
    expect((await review()).seen?.request).not.toHaveProperty("readOnlyMounts");
    await session.close();
  });

  it("never follows a node_modules symlink the check created", async () => {
    const { p, session, checks, review } = await setUp();
    const outside = join(p.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep");
    checks.run = ({ workspaceHostDir }) => {
      symlinkSync(outside, join(workspaceHostDir, "node_modules"));
      return Promise.resolve(PASSED);
    };
    expect(await session.runCheck()).toEqual({ status: "passed" });
    expect((await review()).seen?.request).not.toHaveProperty("readOnlyMounts");
    await session.close();
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
  });

  it.each([
    ["directory", ["mkdir node_modules", "echo tracked > node_modules/own.js"]],
    ["dangling symlink", ["ln -s missing-target node_modules"]],
  ])("does not mount over a tracked node_modules %s", async (_kind, script) => {
    const { session, checks, review, commit } = await setUp();
    await commit([...script, "git add -f node_modules", `${COMMIT} 'Track node_modules'`]);
    checks.run = () => Promise.resolve(PASSED);
    expect(await session.runCheck()).toEqual({ status: "passed" });
    const { outcome, seen } = await review();
    expect(outcome.mutated).toBe(false);
    expect(seen?.request).not.toHaveProperty("readOnlyMounts");
    await session.close();
  });

  it("still passes the check, with a warning, when node_modules cannot be kept", async () => {
    const { p, session, checks, review, warnings } = await setUp();
    checks.run = (input) => {
      // Something else takes the directory's name while the check runs.
      writeFileSync(join(p.worktreeRoot, DEPS), "in the way");
      return installing("v1")(input);
    };
    expect(await session.runCheck()).toEqual({ status: "passed" });
    expect(warnings.join("\n")).toContain("could not keep the check's node_modules");
    expect((await review()).seen?.request).not.toHaveProperty("readOnlyMounts");
    await session.close();
    expect(readdirSync(p.worktreeRoot)).toEqual([]);
  });

  it("clears dependencies that a crashed run left behind when the next session opens", async () => {
    const { p, session } = await setUp();
    await session.runCheck();
    expect(existsSync(join(p.worktreeRoot, DEPS))).toBe(true);
    // No close(): the process died here.
    const next = await openSession(p, { allowReviveDeletedBranch: true });
    expect(existsSync(join(p.worktreeRoot, DEPS))).toBe(false);
    await next.close();
  });
});
