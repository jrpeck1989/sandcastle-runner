/**
 * End-to-end tests for live GitHub Actions delivery across the 4-job boundary:
 *   Plan & Claim -> Engineer (single-provider `all` and provider-separated
 *   `implement -> review -> fix -> rereview -> pr-writer`) -> Publish -> Report
 *
 * Uses real temporary git repositories, real git bundles, a scripted container
 * runtime (`FakeContainerRuntime`), and a stubbed GitHub REST API.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runActionStage } from "../src/action/stages.ts";
import { git, gitTry } from "../src/adapters/git.ts";
import { createTempProject, type TempProject } from "../src/adapters/temp-project.ts";
import { createFakeContainerRuntime } from "./helpers/fake-container-runtime.ts";

const REPO = "example-org/example-repo";
const CLAUDE_KEY = "dummy-live-claude-key";
const CODEX_KEY = "dummy-live-codex-key";
const PLAN_TOKEN = "dummy-plan-app-token";
const PUBLISH_TOKEN = "dummy-publish-app-token";
const REPORT_TOKEN = "dummy-report-app-token";

const cleanups: (() => void)[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
};

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

const sh = (args: readonly string[], cwd: string): Promise<string> =>
  git(["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd });

const remoteTipOrNull = async (remoteDir: string, branch: string): Promise<string | null> => {
  const res = await gitTry(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: remoteDir });
  return res.code === 0 ? res.stdout.trim() : null;
};

const parseGitHubOutputs = (raw: string): Record<string, string> => {
  const outputs: Record<string, string> = {};
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const match = /^([A-Za-z_][A-Za-z0-9_-]*)<<(.+)$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      const key = match[1];
      const delim = match[2];
      const valueLines: string[] = [];
      for (i += 1; i < lines.length && lines[i] !== delim; i += 1) {
        valueLines.push(lines[i] ?? "");
      }
      outputs[key] = valueLines.join("\n");
    }
  }
  return outputs;
};

interface GitHubRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

const createFakeGitHub = (project: TempProject, baseSha: string) => {
  const requests: GitHubRequest[] = [];
  const pulls: Record<string, unknown>[] = [];
  const checkRuns: Record<string, unknown>[] = [];
  const issueLabels = new Set<string>(["ready-for-agent", "factory:run"]);
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const fetchFn = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = init?.method ?? "GET";
    const body: unknown = typeof init?.body === "string" && init.body !== "" ? JSON.parse(init.body) : undefined;
    const path = url.pathname.replace(`/repos/${REPO}`, "");
    requests.push({ method, path, body });

    // Branch protection & repo metadata
    if (method === "GET" && path === "") {
      return json(200, { default_branch: "main", allow_auto_merge: false });
    }
    if (method === "GET" && path === "/branches/main/protection") {
      return json(200, {
        required_pull_request_reviews: { required_approving_review_count: 1 },
        enforce_admins: { enabled: true },
        allow_force_pushes: { enabled: false },
        allow_deletions: { enabled: false },
      });
    }
    if (method === "GET" && path === "/rules/branches/main") return json(200, []);

    const issuePayload = {
      number: 7,
      title: "Add a greeting script",
      body: "Add `greeting.sh` that prints `hello` and a test in `tests/greeting.sh`.",
      state: "open",
      html_url: `https://github.com/${REPO}/issues/7`,
      repository_url: `https://api.github.com/repos/${REPO}`,
      parent_issue_url: null,
      sub_issues_summary: { total: 0, completed: 0, percent_completed: 0 },
      issue_dependencies_summary: { blocked_by: 0, total_blocked_by: 0, blocking: 0, total_blocking: 0 },
      labels: [...issueLabels].map((name) => ({ name })),
    };

    // Issues tracker endpoints
    if (method === "GET" && path === "/issues") {
      return json(200, [issuePayload]);
    }
    if (method === "GET" && path === "/issues/7") {
      return json(200, issuePayload);
    }
    if (method === "GET" && (path === "/issues/7/dependencies/blocked_by" || path === "/issues/7/dependencies/blocking" || path === "/issues/7/sub_issues")) {
      return json(200, []);
    }
    if (method === "GET" && path === "/issues/7/parent") {
      return json(404, { message: "Not Found" });
    }
    if (method === "GET" && path === "/issues/7/comments") {
      return json(200, [
        {
          id: 101,
          body: "Make sure tests/greeting.sh checks exact stdout.",
          created_at: "2026-12-18T00:00:00Z",
          author_association: "OWNER",
          user: { login: "maintainer", type: "User" },
        },
      ]);
    }
    if (method === "POST" && path === "/issues/7/labels") {
      const payload = body as { labels?: string[] };
      for (const label of payload.labels ?? []) issueLabels.add(label);
      return json(200, [...issueLabels].map((name) => ({ name })));
    }
    if (method === "DELETE" && path.startsWith("/issues/7/labels/")) {
      issueLabels.delete(decodeURIComponent(path.slice("/issues/7/labels/".length)));
      return json(200, [...issueLabels].map((name) => ({ name })));
    }

    // Pull requests & branches & compare
    if (method === "GET" && path === "/pulls") return json(200, pulls);
    if (method === "GET" && path === "/pulls/41") {
      return pulls[0] === undefined ? json(404, { message: "Not Found" }) : json(200, pulls[0]);
    }
    if (method === "POST" && path === "/pulls") {
      const { title, body: text, head, base } = body as Record<"title" | "body" | "head" | "base", string>;
      const headSha = await project.remoteTip(head);
      const remoteBaseSha = (await remoteTipOrNull(project.remoteDir, base)) ?? baseSha;
      const pull = {
        number: 41,
        html_url: `https://github.com/${REPO}/pull/41`,
        state: "open",
        draft: false,
        title,
        body: text,
        head: { ref: head, sha: headSha, repo: { full_name: REPO } },
        base: { ref: base, sha: remoteBaseSha },
      };
      pulls.push(pull);
      return json(201, pull);
    }
    const branchMatch = /^\/branches\/(.+)$/.exec(path);
    if (method === "GET" && branchMatch?.[1] !== undefined) {
      const name = decodeURIComponent(branchMatch[1]);
      const sha = await remoteTipOrNull(project.remoteDir, name);
      return sha === null ? json(404, { message: "Branch not found" }) : json(200, { name, commit: { sha } });
    }
    if (method === "GET" && path.startsWith("/compare/")) {
      return json(200, { status: "ahead" });
    }
    if (method === "POST" && path === "/check-runs") {
      const payload = body as Record<string, unknown>;
      const run = {
        id: 901,
        html_url: `https://github.com/${REPO}/runs/901`,
        name: payload.name,
        head_sha: payload.head_sha,
        external_id: payload.external_id,
        status: payload.status,
        conclusion: payload.conclusion,
        app: { slug: "sandcastle-review-app" },
      };
      checkRuns.push(run);
      return json(201, run);
    }

    return json(404, { message: `Unhandled ${method} ${path}` });
  }) as typeof fetch;

  return { requests, pulls, checkRuns, fetchFn };
};

/** Installs a scripted `codex` CLI and fix-aware `claude` CLI for provider-separated live tests. */
const installFakeSplitHarnesses = (runtimeRoot: string): void => {
  const claudeFixScript = String.raw`
const { readFileSync, mkdirSync, writeFileSync, existsSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
const model = args[args.indexOf("--model") + 1];
const prompt = readFileSync(0, "utf8");
const say = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const finish = (result) => {
  say({ type: "assistant", message: { model, content: [{ type: "text", text: result }] } });
  say({
    type: "result", subtype: "success", is_error: false, result, total_cost_usd: 0.25,
    modelUsage: { [model]: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 5, cacheCreationInputTokens: 0, costUSD: 0.25 } },
  });
};
say({ type: "system", subtype: "init", model });
if (prompt.includes("SANDCASTLE-PREFLIGHT-OK")) finish("SANDCASTLE-PREFLIGHT-OK");
else if (existsSync("greeting.sh")) {
  writeFileSync("greeting.sh", "#!/bin/sh\n# Prints hello\necho hello\n");
  execFileSync("git", ["add", "--all"]);
  execFileSync("git", ["commit", "--quiet", "-m", "Add header comment for F-1"]);
  finish("Addressed F-1 by adding a header comment to greeting.sh.\n<promise>COMPLETE</promise>");
} else {
  mkdirSync("tests", { recursive: true });
  writeFileSync("greeting.sh", "#!/bin/sh\necho hello\n");
  writeFileSync("tests/greeting.sh", '#!/bin/sh\ntest "$(sh greeting.sh)" = "hello"\n');
  execFileSync("git", ["add", "--all"]);
  execFileSync("git", ["commit", "--quiet", "-m", "Add greeting.sh"]);
  finish("Every criterion is met.\n<promise>COMPLETE</promise>");
}
`;
  const claudeTarget = join(runtimeRoot, "harness", "claude");
  mkdirSync(dirname(claudeTarget), { recursive: true });
  writeFileSync(claudeTarget, `#!${process.execPath}\n${claudeFixScript}`);
  chmodSync(claudeTarget, 0o755);

  const codexScript = String.raw`
const { readFileSync, writeFileSync, existsSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { join, dirname } = require("node:path");
const root = dirname(dirname(process.argv[1]));
const args = process.argv.slice(2);
const modelIdx = args.indexOf("--model") >= 0 ? args.indexOf("--model") : args.indexOf("-m");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "gpt-5.3-codex";
const prompt = readFileSync(0, "utf8");
const say = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const emit = (text) => {
  say({ type: "thread.started", thread_id: "fake-codex" });
  say({ type: "item.completed", item: { id: "item_0", type: "agent_message", model, text } });
  say({ type: "turn.completed", response: { model }, usage: { input_tokens: 50, output_tokens: 10 } });
};
if (prompt.includes("SANDCASTLE-PREFLIGHT-OK")) {
  emit("SANDCASTLE-PREFLIGHT-OK");
} else if (prompt.includes("Role: pr-writer")) {
  emit(JSON.stringify({
    title: "Add greeting script (#7)",
    body: [
      "## Why", "", "No greeting script existed yet. Ref: #7.",
      "", "## What shipped", "", "- Added greeting.sh with tests.",
      "", "## Checks", "", "- Not checked: manual verification.",
      "", "## Test it yourself", "", "About 1 minute.", "", "### Command line", "", "1. sh greeting.sh (Not run by the author)", "   Expect: prints hello.",
      "", "## Decisions needed", "", "None.",
      "", "## Risk", "", "**Door:** two-way. **Blast radius:** new script only.",
    ].join("\n"),
  }));
} else {
  const countFile = join(root, "codex-review-count.txt");
  const count = existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) + 1 : 1;
  writeFileSync(countFile, String(count));
  if (count === 1) {
    emit(JSON.stringify({
      verdict: "request-changes",
      summary: "Please add a doc comment to greeting.sh.",
      findings: [{
        id: "F-1",
        axis: "documentation",
        severity: "minor",
        file: "greeting.sh",
        line: 1,
        summary: "Add header comment",
        evidence: "greeting.sh has no comment",
        suggestedFix: "Add a short comment line",
      }],
      priorFindings: [],
    }));
  } else {
    emit(JSON.stringify({
      verdict: "approve",
      summary: "Header comment added; all criteria met.",
      findings: [],
      priorFindings: [{ id: "F-1", status: "fixed", evidence: "Comment present in greeting.sh" }],
    }));
  }
}
`;
  const target = join(runtimeRoot, "harness", "codex");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `#!${process.execPath}\n${codexScript}`);
  chmodSync(target, 0o755);
};

describe("live GitHub Actions delivery (Plan & Claim -> Engineer -> Publish -> Report)", () => {
  it("runs single-provider live delivery end-to-end with strict container secret isolation and bundle push", async () => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const scratch = makeTempDir("sandcastle-live-ci-");
    const runtimeRoot = join(scratch, "runtime");
    const runtime = createFakeContainerRuntime(runtimeRoot, { images: ["sandbox:test"] });

    // Commit consumer config in the repo so base bundle contains it
    writeFileSync(
      join(project.repoDir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: { command: "sh check.sh", timeoutMs: 20_000 },
        verifiedCapabilities: { requireVerifiedModels: false },
        container: { image: "sandbox:test", egress: { profile: "unrestricted" } },
      }),
    );
    await sh(["add", "sandcastle-runner.config.json"], project.repoDir);
    await sh(["commit", "--quiet", "-m", "Add runner config"], project.repoDir);
    await sh(["push", "--quiet", "origin", "HEAD:refs/heads/main"], project.repoDir);
    const baseSha = await sh(["rev-parse", "HEAD"], project.repoDir);

    const github = createFakeGitHub(project, baseSha);
    const artifactDir = join(scratch, "artifacts");
    const planOutFile = join(scratch, "plan-out.txt");
    writeFileSync(planOutFile, "");

    // Job 1: Plan & Claim (live, read + issues:write token only)
    const planned = await runActionStage({
      cwd: project.repoDir,
      fetchFn: github.fetchFn,
      env: {
        INPUT_STAGE: "plan-claim",
        INPUT_MODE: "live",
        "INPUT_CONFIG-PATH": "sandcastle-runner.config.json",
        "INPUT_DEFAULT-BRANCH": "main",
        "INPUT_ARTIFACT-DIR": artifactDir,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REPOSITORY: REPO,
        GITHUB_ACTOR: "maintainer",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_PROTECTED: "true",
        GITHUB_RUN_ID: "live-run-1",
        GITHUB_OUTPUT: planOutFile,
        GITHUB_TOKEN: PLAN_TOKEN,
      },
    });
    expect(planned.exitCode, planned.stdout + planned.stderr).toBe(0);
    const planOutputs = parseGitHubOutputs(readFileSync(planOutFile, "utf8"));
    expect(planOutputs.should_run).toBe("true");
    expect(planOutputs.ticket_id).toBe("7");
    expect(planOutputs.branch).toBe("factory/issue-7");
    expect(planOutputs.base_sha).toBe(baseSha);
    expect(existsSync(join(artifactDir, "delivery-plan.json"))).toBe(true);
    expect(existsSync(join(artifactDir, "runner-config.json"))).toBe(true);
    expect(existsSync(join(artifactDir, "ticket-context.json"))).toBe(true);
    expect(existsSync(join(artifactDir, "repo-base.bundle"))).toBe(true);

    // Job 2: Engineer (live, single-provider `all`, EMPTY workspace, ZERO GitHub tokens)
    const emptyEngineerCwd = join(scratch, "empty-engineer");
    mkdirSync(emptyEngineerCwd);
    const engOutFile = join(scratch, "eng-out.txt");
    writeFileSync(engOutFile, "");
    const engineered = await runActionStage({
      cwd: emptyEngineerCwd,
      env: {
        PATH: runtime.path,
        HOME: scratch,
        INPUT_STAGE: "engineer",
        INPUT_MODE: "live",
        "INPUT_ROLE-SCOPE": "all",
        INPUT_PROVIDER: "claude-code",
        "INPUT_PLAN-PATH": join(artifactDir, "delivery-plan.json"),
        "INPUT_ARTIFACT-DIR": artifactDir,
        GITHUB_ACTIONS: "true",
        GITHUB_OUTPUT: engOutFile,
        SANDCASTLE_PROVIDER_MODE: "live",
        SANDCASTLE_CLAUDE_API_KEY: CLAUDE_KEY,
        SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: "",
      },
    });
    expect(engineered.exitCode, engineered.stdout + engineered.stderr).toBe(0);
    const engOutputs = parseGitHubOutputs(readFileSync(engOutFile, "utf8"));
    expect(engOutputs.approved).toBe("true");
    expect(engOutputs.needs_fix).toBe("false");
    expect(engOutputs.outcome).toBe("approved");

    // Verify all required Engineer artifacts were written
    expect(existsSync(join(artifactDir, "checkpoint.json"))).toBe(true);
    expect(existsSync(join(artifactDir, "candidate.bundle"))).toBe(true);
    expect(existsSync(join(artifactDir, "check-evidence.json"))).toBe(true);
    expect(existsSync(join(artifactDir, "review-record.json"))).toBe(true);

    const checkpoint = JSON.parse(readFileSync(join(artifactDir, "checkpoint.json"), "utf8")) as {
      stage: string;
      headSha: string;
      baseSha: string;
      prCopyState?: { title: string };
    };
    expect(checkpoint.stage).toBe("pr-copied");
    expect(checkpoint.baseSha).toBe(baseSha);
    expect(checkpoint.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(checkpoint.prCopyState?.title).toBe("Add a greeting command (#7)");

    const checkEvidence = JSON.parse(readFileSync(join(artifactDir, "check-evidence.json"), "utf8")) as {
      check?: { status: string };
    };
    expect(checkEvidence.check?.status).toBe("passed");

    const reviewRecord = JSON.parse(readFileSync(join(artifactDir, "review-record.json"), "utf8")) as {
      status: string;
    };
    expect(reviewRecord.status).toBe("approved");

    // Verify strict container secret isolation:
    // - Agent containers hold ONLY ANTHROPIC_API_KEY (zero GitHub tokens, zero other provider keys)
    // - Check containers hold ZERO secrets and run with --network=none and --cap-drop=ALL
    const containers = runtime.containers();
    const checkContainers = containers.filter((c) => c.script.includes("sh check.sh"));
    const agentContainers = containers.filter((c) => !c.script.includes("sh check.sh"));
    expect(checkContainers.length).toBeGreaterThanOrEqual(1);
    expect(agentContainers.length).toBeGreaterThanOrEqual(3); // preflight + implement + review + pr-writer
    for (const c of checkContainers) {
      expect(c.envNames.filter((name) => /TOKEN|KEY|SECRET|ANTHROPIC|OPENAI|GEMINI|OPENROUTER/i.test(name))).toEqual([]);
      expect(c.cliSecretNames).toEqual([]);
      expect(c.args).toContain("--cap-drop");
      expect(c.args).toContain("ALL");
      expect(c.args).toContain("none");
    }
    for (const c of agentContainers) {
      expect(c.envNames).toEqual(["ANTHROPIC_API_KEY"]);
      expect(c.cliSecretNames).toEqual(["ANTHROPIC_API_KEY"]);
      expect(c.args).toContain("--cap-drop");
      expect(c.args).toContain("ALL");
    }

    // Engineer had ZERO GitHub credentials, so remote still does NOT have factory/issue-7 yet!
    expect(await remoteTipOrNull(project.remoteDir, "factory/issue-7")).toBeNull();

    // Job 3: Publish (live, Publish App token only, ZERO provider credentials)
    const emptyPublishCwd = join(scratch, "empty-publish");
    mkdirSync(emptyPublishCwd);
    const pubOutFile = join(scratch, "pub-out.txt");
    writeFileSync(pubOutFile, "");
    const published = await runActionStage({
      cwd: emptyPublishCwd,
      fetchFn: github.fetchFn,
      gitRemoteUrl: project.remoteDir,
      env: {
        PATH: process.env.PATH,
        HOME: scratch,
        INPUT_STAGE: "publish",
        INPUT_MODE: "live",
        "INPUT_ARTIFACT-DIR": artifactDir,
        GITHUB_ACTIONS: "true",
        GITHUB_REPOSITORY: REPO,
        GITHUB_OUTPUT: pubOutFile,
        GITHUB_PUBLISH_TOKEN: PUBLISH_TOKEN,
      },
    });
    expect(published.exitCode, published.stdout + published.stderr).toBe(0);
    const pubOutputs = parseGitHubOutputs(readFileSync(pubOutFile, "utf8"));
    expect(pubOutputs.published).toBe("true");
    expect(pubOutputs.pr_number).toBe("41");

    // Verify Publish pushed candidate.bundle to remote issue branch and opened the PR!
    expect(await project.remoteTip("factory/issue-7")).toBe(checkpoint.headSha);
    expect(github.pulls).toHaveLength(1);

    // Job 4: Report (live, Checks-write-only App token)
    const reportOutFile = join(scratch, "report-out.txt");
    writeFileSync(reportOutFile, "");
    const reported = await runActionStage({
      cwd: emptyPublishCwd,
      fetchFn: github.fetchFn,
      env: {
        INPUT_STAGE: "report",
        INPUT_MODE: "live",
        "INPUT_ARTIFACT-DIR": artifactDir,
        INPUT_PR: pubOutputs.pr_number,
        GITHUB_ACTIONS: "true",
        GITHUB_REPOSITORY: REPO,
        GITHUB_OUTPUT: reportOutFile,
        GITHUB_REPORT_TOKEN: REPORT_TOKEN,
      },
    });
    expect(reported.exitCode, reported.stdout + reported.stderr).toBe(0);
    expect(github.checkRuns).toHaveLength(1);
    expect(github.checkRuns[0]?.external_id).toBe(`pr-41:${baseSha}`);
  }, 60_000);

  it("chains provider-separated live Engineer jobs (implement -> review -> fix -> rereview -> pr-writer) -> Publish", async () => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const scratch = makeTempDir("sandcastle-live-split-");
    const runtimeRoot = join(scratch, "runtime");
    const runtime = createFakeContainerRuntime(runtimeRoot, { images: ["sandbox:test"] });
    installFakeSplitHarnesses(runtimeRoot);

    writeFileSync(
      join(project.repoDir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        prCopyMode: "llm",
        checks: { command: "sh check.sh", timeoutMs: 20_000 },
        verifiedCapabilities: { requireVerifiedModels: false },
        container: { image: "sandbox:test", egress: { profile: "unrestricted" } },
        roles: {
          implement: { preset: "claude-opus" },
          fix: { preset: "claude-opus" },
          review: { preset: "codex-astra" },
          "pr-writer": { preset: "codex-luna" },
        },
      }),
    );
    await sh(["add", "sandcastle-runner.config.json"], project.repoDir);
    await sh(["commit", "--quiet", "-m", "Add multi-provider config"], project.repoDir);
    await sh(["push", "--quiet", "origin", "HEAD:refs/heads/main"], project.repoDir);
    const baseSha = await sh(["rev-parse", "HEAD"], project.repoDir);

    const github = createFakeGitHub(project, baseSha);
    const artifactDir = join(scratch, "artifacts");
    const emptyCwd = join(scratch, "empty");
    mkdirSync(emptyCwd);

    // 1. Plan & Claim
    const planned = await runActionStage({
      cwd: project.repoDir,
      fetchFn: github.fetchFn,
      env: {
        INPUT_STAGE: "plan-claim",
        INPUT_MODE: "live",
        "INPUT_CONFIG-PATH": "sandcastle-runner.config.json",
        "INPUT_DEFAULT-BRANCH": "main",
        "INPUT_ARTIFACT-DIR": artifactDir,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REPOSITORY: REPO,
        GITHUB_ACTOR: "maintainer",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_PROTECTED: "true",
        GITHUB_RUN_ID: "split-run-1",
        GITHUB_TOKEN: PLAN_TOKEN,
      },
    });
    expect(planned.exitCode, planned.stdout + planned.stderr).toBe(0);

    const runEng = async (roleScope: string, provider: string, secretEnv: Record<string, string>) => {
      const outFile = join(scratch, `out-${roleScope}-${String(Date.now())}-${String(Math.random())}.txt`);
      writeFileSync(outFile, "");
      const res = await runActionStage({
        cwd: emptyCwd,
        env: {
          PATH: runtime.path,
          HOME: scratch,
          INPUT_STAGE: "engineer",
          INPUT_MODE: "live",
          "INPUT_ROLE-SCOPE": roleScope,
          INPUT_PROVIDER: provider,
          "INPUT_PLAN-PATH": join(artifactDir, "delivery-plan.json"),
          "INPUT_ARTIFACT-DIR": artifactDir,
          GITHUB_ACTIONS: "true",
          GITHUB_OUTPUT: outFile,
          SANDCASTLE_PROVIDER_MODE: "live",
          ...secretEnv,
        },
      });
      return { res, outputs: parseGitHubOutputs(readFileSync(outFile, "utf8")) };
    };

    // 2A. Implement (Claude-only)
    const impl = await runEng("implement", "claude-code", { SANDCASTLE_CLAUDE_API_KEY: CLAUDE_KEY });
    expect(impl.res.exitCode, impl.res.stdout + impl.res.stderr).toBe(0);
    expect(impl.outputs.outcome).toBe("ready-for-review");
    expect(existsSync(join(artifactDir, "candidate.bundle"))).toBe(true);

    // 2B. Review round 1 (Codex-only) -> requests changes (`needs_fix=true`, exit 0!)
    const rev1 = await runEng("review", "codex", { SANDCASTLE_CODEX_API_KEY: CODEX_KEY });
    expect(rev1.res.exitCode, rev1.res.stdout + rev1.res.stderr).toBe(0);
    expect(rev1.outputs.approved).toBe("false");
    expect(rev1.outputs.needs_fix).toBe("true");
    expect(existsSync(join(artifactDir, "review-record.json"))).toBe(true);

    // 2C. Fix (Claude-only) -> commits fix + secret-free verify
    const fix = await runEng("fix", "claude-code", { SANDCASTLE_CLAUDE_API_KEY: CLAUDE_KEY });
    expect(fix.res.exitCode, fix.res.stdout + fix.res.stderr).toBe(0);
    expect(fix.outputs.outcome).toBe("ready-for-review");

    // 2D. Re-review (Codex-only) -> approves without overwriting check-evidence.json!
    const rev2 = await runEng("review", "codex", { SANDCASTLE_CODEX_API_KEY: CODEX_KEY });
    expect(rev2.res.exitCode, rev2.res.stdout + rev2.res.stderr).toBe(0);
    expect(rev2.outputs.approved).toBe("true");
    expect(rev2.outputs.needs_fix).toBe("false");

    // 2E. PR-writer (Codex-only) -> writes PR copy while preserving fix's check-evidence.json!
    const prWriter = await runEng("pr-writer", "codex", { SANDCASTLE_CODEX_API_KEY: CODEX_KEY });
    expect(prWriter.res.exitCode, prWriter.res.stdout + prWriter.res.stderr).toBe(0);
    expect(prWriter.outputs.approved).toBe("true");
    const preservedCheckEvidence = JSON.parse(readFileSync(join(artifactDir, "check-evidence.json"), "utf8")) as {
      roleScope: string;
      provider: string;
    };
    expect(preservedCheckEvidence.roleScope).toBe("fix");
    expect(preservedCheckEvidence.provider).toBe("claude-code");

    // 3. Publish -> reads trusted delivery-plan via INPUT_PLAN-PATH, imports candidate.bundle, pushes non-force, opens PR
    const published = await runActionStage({
      cwd: emptyCwd,
      fetchFn: github.fetchFn,
      gitRemoteUrl: project.remoteDir,
      env: {
        PATH: process.env.PATH,
        HOME: scratch,
        INPUT_STAGE: "publish",
        INPUT_MODE: "live",
        "INPUT_PLAN-PATH": join(artifactDir, "delivery-plan.json"),
        "INPUT_ARTIFACT-DIR": artifactDir,
        GITHUB_ACTIONS: "true",
        GITHUB_REPOSITORY: REPO,
        GITHUB_PUBLISH_TOKEN: PUBLISH_TOKEN,
      },
    });
    expect(published.exitCode, published.stdout + published.stderr).toBe(0);
    expect(github.pulls).toHaveLength(1);
  }, 60_000);

  it("refuses Publish when candidate.bundle does not descend from the planned base commit", async () => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const scratch = makeTempDir("sandcastle-live-bad-bundle-");
    const runtimeRoot = join(scratch, "runtime");
    const runtime = createFakeContainerRuntime(runtimeRoot, { images: ["sandbox:test"] });

    writeFileSync(
      join(project.repoDir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: { command: "sh check.sh", timeoutMs: 20_000 },
        verifiedCapabilities: { requireVerifiedModels: false },
        container: { image: "sandbox:test", egress: { profile: "unrestricted" } },
      }),
    );
    await sh(["add", "sandcastle-runner.config.json"], project.repoDir);
    await sh(["commit", "--quiet", "-m", "Add runner config"], project.repoDir);
    await sh(["push", "--quiet", "origin", "HEAD:refs/heads/main"], project.repoDir);
    const baseSha = await sh(["rev-parse", "HEAD"], project.repoDir);

    const github = createFakeGitHub(project, baseSha);
    const artifactDir = join(scratch, "artifacts");
    const emptyCwd = join(scratch, "empty");
    mkdirSync(emptyCwd);

    // Run Plan & Claim + Engineer to get valid artifacts first
    const planned = await runActionStage({
      cwd: project.repoDir,
      fetchFn: github.fetchFn,
      env: {
        INPUT_STAGE: "plan-claim",
        INPUT_MODE: "live",
        "INPUT_CONFIG-PATH": "sandcastle-runner.config.json",
        "INPUT_DEFAULT-BRANCH": "main",
        "INPUT_ARTIFACT-DIR": artifactDir,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REPOSITORY: REPO,
        GITHUB_ACTOR: "maintainer",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_PROTECTED: "true",
        GITHUB_RUN_ID: "bad-bundle-1",
        GITHUB_TOKEN: PLAN_TOKEN,
      },
    });
    expect(planned.exitCode).toBe(0);

    const engineered = await runActionStage({
      cwd: emptyCwd,
      env: {
        PATH: runtime.path,
        HOME: scratch,
        INPUT_STAGE: "engineer",
        INPUT_MODE: "live",
        "INPUT_ROLE-SCOPE": "all",
        INPUT_PROVIDER: "claude-code",
        "INPUT_PLAN-PATH": join(artifactDir, "delivery-plan.json"),
        "INPUT_ARTIFACT-DIR": artifactDir,
        GITHUB_ACTIONS: "true",
        SANDCASTLE_PROVIDER_MODE: "live",
        SANDCASTLE_CLAUDE_API_KEY: CLAUDE_KEY,
      },
    });
    expect(engineered.exitCode).toBe(0);

    // Replace candidate.bundle with an unrelated commit that does NOT descend from baseSha,
    // and even forge checkpoint.json's headSha + approvedEvidence.headSha to match the rogue commit!
    const rogueRepo = join(scratch, "rogue-repo");
    await sh(["init", "--quiet", "--initial-branch=factory/issue-7", rogueRepo], scratch);
    writeFileSync(join(rogueRepo, "evil.txt"), "not descended from base\n");
    await sh(["add", "evil.txt"], rogueRepo);
    await sh(["commit", "--quiet", "-m", "Unrelated root commit"], rogueRepo);
    const rogueSha = await sh(["rev-parse", "HEAD"], rogueRepo);
    await sh(["bundle", "create", join(artifactDir, "candidate.bundle"), "refs/heads/factory/issue-7"], rogueRepo);

    const cp = JSON.parse(readFileSync(join(artifactDir, "checkpoint.json"), "utf8")) as {
      headSha: string;
      reviewState: { approvedEvidence: { headSha: string } };
    };
    cp.headSha = rogueSha;
    cp.reviewState.approvedEvidence.headSha = rogueSha;
    writeFileSync(join(artifactDir, "checkpoint.json"), `${JSON.stringify(cp, null, 2)}\n`);

    const published = await runActionStage({
      cwd: emptyCwd,
      fetchFn: github.fetchFn,
      gitRemoteUrl: project.remoteDir,
      env: {
        PATH: process.env.PATH,
        HOME: scratch,
        INPUT_STAGE: "publish",
        INPUT_MODE: "live",
        "INPUT_PLAN-PATH": join(artifactDir, "delivery-plan.json"),
        "INPUT_ARTIFACT-DIR": artifactDir,
        GITHUB_ACTIONS: "true",
        GITHUB_REPOSITORY: REPO,
        GITHUB_PUBLISH_TOKEN: PUBLISH_TOKEN,
      },
    });
    expect(published.exitCode).toBe(1);
    expect(published.stdout).toContain("::error::");
    expect(published.stdout).toMatch(/descend|ancestor|lineage/i);
    // Remote must NOT have the rogue branch and GitHub must NOT have any PR created!
    expect(await remoteTipOrNull(project.remoteDir, "factory/issue-7")).toBeNull();
    expect(github.pulls).toHaveLength(0);

    // Also verify Publish fails closed when delivery-plan.json is missing (never trusts checkpoint.baseSha alone)
    rmSync(join(artifactDir, "delivery-plan.json"));
    const missingPlan = await runActionStage({
      cwd: emptyCwd,
      fetchFn: github.fetchFn,
      gitRemoteUrl: project.remoteDir,
      env: {
        PATH: process.env.PATH,
        HOME: scratch,
        INPUT_STAGE: "publish",
        INPUT_MODE: "live",
        "INPUT_ARTIFACT-DIR": artifactDir,
        GITHUB_ACTIONS: "true",
        GITHUB_REPOSITORY: REPO,
        GITHUB_PUBLISH_TOKEN: PUBLISH_TOKEN,
      },
    });
    expect(missingPlan.exitCode).toBe(1);
    expect(missingPlan.stdout).toMatch(/delivery-plan\.json/i);
  }, 60_000);

  it("refuses live Engineer when the base bundle contains a forbidden .sandcastle/.env secret before starting any container", async () => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const scratch = makeTempDir("sandcastle-live-bad-env-");
    const runtimeRoot = join(scratch, "runtime");
    const runtime = createFakeContainerRuntime(runtimeRoot, { images: ["sandbox:test"] });

    mkdirSync(join(project.repoDir, ".sandcastle"), { recursive: true });
    writeFileSync(join(project.repoDir, ".sandcastle", ".env"), "GITHUB_TOKEN=\n");
    writeFileSync(
      join(project.repoDir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: { command: "sh check.sh", timeoutMs: 20_000 },
        verifiedCapabilities: { requireVerifiedModels: false },
        container: { image: "sandbox:test", egress: { profile: "unrestricted" } },
      }),
    );
    await sh(["add", ".sandcastle/.env", "sandcastle-runner.config.json"], project.repoDir);
    await sh(["commit", "--quiet", "-m", "Add forbidden sandbox env"], project.repoDir);
    await sh(["push", "--quiet", "origin", "HEAD:refs/heads/main"], project.repoDir);
    const baseSha = await sh(["rev-parse", "HEAD"], project.repoDir);

    const github = createFakeGitHub(project, baseSha);
    const artifactDir = join(scratch, "artifacts");
    const emptyCwd = join(scratch, "empty");
    mkdirSync(emptyCwd);

    const planned = await runActionStage({
      cwd: project.repoDir,
      fetchFn: github.fetchFn,
      env: {
        INPUT_STAGE: "plan-claim",
        INPUT_MODE: "live",
        "INPUT_CONFIG-PATH": "sandcastle-runner.config.json",
        "INPUT_DEFAULT-BRANCH": "main",
        "INPUT_ARTIFACT-DIR": artifactDir,
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REPOSITORY: REPO,
        GITHUB_ACTOR: "maintainer",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_PROTECTED: "true",
        GITHUB_RUN_ID: "bad-env-1",
        GITHUB_TOKEN: PLAN_TOKEN,
      },
    });
    expect(planned.exitCode).toBe(0);

    const engineered = await runActionStage({
      cwd: emptyCwd,
      env: {
        PATH: runtime.path,
        HOME: scratch,
        INPUT_STAGE: "engineer",
        INPUT_MODE: "live",
        "INPUT_ROLE-SCOPE": "all",
        INPUT_PROVIDER: "claude-code",
        "INPUT_PLAN-PATH": join(artifactDir, "delivery-plan.json"),
        "INPUT_ARTIFACT-DIR": artifactDir,
        GITHUB_ACTIONS: "true",
        SANDCASTLE_PROVIDER_MODE: "live",
        SANDCASTLE_CLAUDE_API_KEY: CLAUDE_KEY,
      },
    });
    expect(engineered.exitCode).toBe(1);
    expect(engineered.stdout).toContain("GITHUB_TOKEN");
    expect(runtime.containers()).toEqual([]);
  }, 60_000);
});
