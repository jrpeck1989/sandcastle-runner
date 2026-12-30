/**
 * End-to-end tests for live GitHub Actions delivery across the 5-job boundary:
 *   Plan & Claim -> Engineer (single-provider `all` and provider-separated
 *   `implement -> review -> fix -> rereview -> pr-writer`) -> Publish -> Report
 *   -> Settle Ticket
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
import { createFakeContainerRuntime, type FakeRuntimeOptions } from "./helpers/fake-container-runtime.ts";
import { createFakeLinearServer } from "./helpers/fake-linear.ts";

const REPO = "example-org/example-repo";
const CLAUDE_KEY = "dummy-live-claude-key";
const CODEX_KEY = "dummy-live-codex-key";
const PLAN_TOKEN = "dummy-plan-app-token";
const PUBLISH_TOKEN = "dummy-publish-app-token";
const REPORT_TOKEN = "dummy-report-app-token";
const SETTLE_TOKEN = "dummy-settle-app-token";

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
  const comments: string[] = [];
  /** Set to make GitHub refuse these issue writes, as it would for a token without issues:write. */
  const refuse = { labels: false, comments: false };
  const tickets = new Map(
    [
      { number: 7, title: "Add a greeting script", body: "Add `greeting.sh` that prints `hello` and a test in `tests/greeting.sh`." },
      { number: 8, title: "Add a farewell script", body: "Add `farewell.sh` that prints `bye`." },
    ].map((ticket) => [
      ticket.number,
      {
        ...ticket,
        labels: new Set<string>(["ready-for-agent", "factory:run"]),
        blockedBy: new Set<number>(),
        blocking: new Set<number>(),
      },
    ]),
  );
  const labelsOf = (issue: number): string[] => [...(tickets.get(issue)?.labels ?? [])].sort();
  const blockTicket = (child: number, blocker: number): void => {
    tickets.get(child)?.blockedBy.add(blocker);
    tickets.get(blocker)?.blocking.add(child);
  };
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

    const issuePayload = (ticket: {
      number: number;
      title: string;
      body: string;
      labels: ReadonlySet<string>;
      blockedBy: ReadonlySet<number>;
      blocking: ReadonlySet<number>;
    }) => ({
      number: ticket.number,
      title: ticket.title,
      body: ticket.body,
      state: "open",
      html_url: `https://github.com/${REPO}/issues/${ticket.number}`,
      repository_url: `https://api.github.com/repos/${REPO}`,
      parent_issue_url: null,
      sub_issues_summary: { total: 0, completed: 0, percent_completed: 0 },
      issue_dependencies_summary: {
        blocked_by: ticket.blockedBy.size,
        total_blocked_by: ticket.blockedBy.size,
        blocking: ticket.blocking.size,
        total_blocking: ticket.blocking.size,
      },
      labels: [...ticket.labels].map((name) => ({ name })),
    });

    // Issues tracker endpoints
    if (method === "GET" && path === "/issues") {
      return json(200, [...tickets.values()].map(issuePayload));
    }
    const issueMatch = /^\/issues\/(\d+)(\/.*)?$/.exec(path);
    const ticket = tickets.get(Number(issueMatch?.[1]));
    if (ticket !== undefined) {
      const rest = issueMatch?.[2] ?? "";
      if (method === "GET" && rest === "") return json(200, issuePayload(ticket));
      const dependencyRefs = (ids: ReadonlySet<number>) =>
        [...ids].map((id) => ({
          number: id,
          state: "open",
          repository_url: `https://api.github.com/repos/${REPO}`,
        }));
      if (method === "GET" && rest === "/dependencies/blocked_by") {
        return json(200, dependencyRefs(ticket.blockedBy));
      }
      if (method === "GET" && rest === "/dependencies/blocking") {
        return json(200, dependencyRefs(ticket.blocking));
      }
      if (method === "GET" && rest === "/sub_issues") return json(200, []);
      if (method === "GET" && rest === "/parent") return json(404, { message: "Not Found" });
      if (method === "GET" && rest === "/comments") {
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
      if (method === "POST" && rest === "/comments") {
        if (refuse.comments) return json(403, { message: "Resource not accessible by integration" });
        comments.push((body as { body: string }).body);
        return json(201, { id: 200 + comments.length, html_url: `https://github.com/${REPO}/issues/${ticket.number}#issuecomment` });
      }
      if (method === "POST" && rest === "/labels") {
        if (refuse.labels) return json(403, { message: "Resource not accessible by integration" });
        for (const label of (body as { labels?: string[] }).labels ?? []) ticket.labels.add(label);
        return json(200, [...ticket.labels].map((name) => ({ name })));
      }
      if (method === "DELETE" && rest.startsWith("/labels/")) {
        if (refuse.labels) return json(403, { message: "Resource not accessible by integration" });
        ticket.labels.delete(decodeURIComponent(rest.slice("/labels/".length)));
        return json(200, [...ticket.labels].map((name) => ({ name })));
      }
    }

    // Pull requests & branches & compare
    if (method === "GET" && path === "/pulls") return json(200, pulls);
    if (method === "GET" && path === "/pulls/41") {
      return pulls[0] === undefined ? json(404, { message: "Not Found" }) : json(200, pulls[0]);
    }
    if (method === "GET" && /^\/pulls\/\d+\/reviews$/.test(path)) return json(200, []);
    const checkRunsMatch = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(path);
    if (method === "GET" && checkRunsMatch?.[1] !== undefined) {
      const matching = checkRuns.filter((run) => run.head_sha === checkRunsMatch[1]);
      return json(200, { total_count: matching.length, check_runs: matching });
    }
    if (method === "GET" && /^\/commits\/[0-9a-f]{40}\/status$/.test(path)) {
      return json(200, { state: "pending", total_count: 0 });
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

  return { requests, pulls, checkRuns, comments, refuse, tickets, blockTicket, labelsOf, fetchFn };
};

type FakeGitHub = ReturnType<typeof createFakeGitHub>;

const PLAN_ENV = {
  INPUT_STAGE: "plan-claim",
  INPUT_MODE: "live",
  "INPUT_DEFAULT-BRANCH": "main",
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REPOSITORY: REPO,
  GITHUB_ACTOR: "maintainer",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_PROTECTED: "true",
  GITHUB_RUN_ID: "1001",
  GITHUB_TOKEN: PLAN_TOKEN,
};

/** Runs Plan & Claim and returns the job outputs, step summary, and plan artifact the later jobs would see. */
const planAndClaim = async (
  project: TempProject,
  github: FakeGitHub,
  artifactDir: string,
  extraEnv: Record<string, string> = {},
) => {
  const scratch = makeTempDir("sandcastle-plan-out-");
  const outFile = join(scratch, "out.txt");
  const summaryFile = join(scratch, "summary.md");
  writeFileSync(outFile, "");
  writeFileSync(summaryFile, "");
  const result = await runActionStage({
    cwd: project.repoDir,
    fetchFn: github.fetchFn,
    env: {
      ...PLAN_ENV,
      "INPUT_ARTIFACT-DIR": artifactDir,
      GITHUB_OUTPUT: outFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      ...extraEnv,
    },
  });
  const planFile = join(artifactDir, "delivery-plan.json");
  return {
    result,
    outputs: parseGitHubOutputs(readFileSync(outFile, "utf8")),
    summary: readFileSync(summaryFile, "utf8"),
    plan: existsSync(planFile) ? (JSON.parse(readFileSync(planFile, "utf8")) as Record<string, unknown>) : undefined,
  };
};

const SKIPPED = { result: "skipped", outputs: {} };
const FAILED = { result: "failure", outputs: {} };
const PUBLISHED = {
  result: "success",
  outputs: { published: "true", pr_number: "41", pr_url: `https://github.com/${REPO}/pull/41` },
};

/** Runs Settle Ticket in an empty workspace with only what the workflow's `settle` job passes. */
const settleTicket = (
  github: FakeGitHub,
  planOutputs: Record<string, string>,
  jobResults: Record<string, unknown>,
  env: Record<string, string> = {},
) =>
  runActionStage({
    cwd: makeTempDir("sandcastle-empty-settle-"),
    fetchFn: github.fetchFn,
    env: {
      INPUT_STAGE: "settle",
      INPUT_MODE: "live",
      INPUT_TICKET: planOutputs.ticket_id ?? "",
      "INPUT_TRACKER-CONFIG": planOutputs.tracker_config ?? "",
      "INPUT_JOB-RESULTS": JSON.stringify({ "plan-claim": { result: "success", outputs: planOutputs }, ...jobResults }, null, 2),
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: REPO,
      GITHUB_RUN_ID: "1001",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_TOKEN: SETTLE_TOKEN,
      ...env,
    },
  });

/** Installs a scripted `codex` CLI and fix-aware `claude` CLI for provider-separated live tests. */
const installFakeSplitHarnesses = (runtimeRoot: string, approveAfterFixes: number | "never"): void => {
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
  writeFileSync("greeting.sh", readFileSync("greeting.sh", "utf8").replace("echo hello", "# Prints hello\necho hello"));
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
  } else if (${JSON.stringify(approveAfterFixes)} === "never" || count <= ${JSON.stringify(approveAfterFixes)}) {
    emit(JSON.stringify({
      verdict: "request-changes",
      summary: "The comment does not say what the script prints.",
      findings: [],
      priorFindings: [{ id: "F-1", status: "still-open", evidence: "greeting.sh:2 is vague" }],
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

describe("live GitHub Actions delivery (Plan & Claim -> Engineer -> Publish -> Report -> Settle Ticket)", () => {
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

    // Until the ticket is settled, the queue still treats it as running and refuses every other ticket.
    expect(github.labelsOf(7)).toContain("factory:implementing");
    const refused = await planAndClaim(project, github, join(scratch, "refused"));
    expect(refused.outputs.should_run).toBe("false");
    expect(refused.result.stdout).toContain("One ticket runs at a time");

    // Job 5: Settle Ticket (live, issues:write token only)
    const settled = await settleTicket(github, planOutputs, {
      "engineer-claude": { result: "success", outputs: engOutputs },
      publish: { result: "success", outputs: pubOutputs },
      report: { result: "success", outputs: {} },
    });
    expect(settled.exitCode, settled.stdout + settled.stderr).toBe(0);
    expect(github.labelsOf(7)).toEqual(["factory:awaiting-human", "factory:run", "ready-for-agent"]);
    expect(github.comments).toEqual([]);

    // The queue moves on to the second ticket.
    const next = await planAndClaim(project, github, join(scratch, "next"));
    expect(next.result.exitCode, next.result.stdout).toBe(0);
    expect(next.outputs).toMatchObject({ should_run: "true", ticket_id: "8" });
  }, 60_000);

  it.each([
    { rounds: 1, ending: "approves" },
    { rounds: 2, ending: "approves" },
    { rounds: 3, ending: "approves" },
    { rounds: 1, ending: "rejects" },
    { rounds: 3, ending: "rejects" },
  ] as const)("chains provider-separated live Engineer jobs through $rounds fix round(s) when the last re-review $ending", async ({ rounds, ending }) => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const scratch = makeTempDir("sandcastle-live-split-");
    const runtimeRoot = join(scratch, "runtime");
    const runtime = createFakeContainerRuntime(runtimeRoot, { images: ["sandbox:test"] });
    installFakeSplitHarnesses(runtimeRoot, ending === "approves" ? rounds : "never");

    writeFileSync(
      join(project.repoDir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        // An approval needs no spare cycles; a rejection only ends the run once they are used up.
        maxFixCycles: ending === "approves" ? 3 : rounds,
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

    let last = rev1;
    for (let round = 1; round <= rounds; round += 1) {
      // 2C. Fix (Claude-only) -> commits fix + secret-free verify
      const fix = await runEng("fix", "claude-code", { SANDCASTLE_CLAUDE_API_KEY: CLAUDE_KEY });
      expect(fix.res.exitCode, fix.res.stdout + fix.res.stderr).toBe(0);
      expect(fix.outputs.outcome).toBe("ready-for-review");

      // 2D. Re-review (Codex-only) -> decides without overwriting check-evidence.json!
      last = await runEng("review", "codex", { SANDCASTLE_CODEX_API_KEY: CODEX_KEY });
      expect(last.res.exitCode, last.res.stdout + last.res.stderr).toBe(0);
      if (round < rounds) expect(last.outputs).toMatchObject({ outcome: "needs-fix", approved: "false", needs_fix: "true" });
    }
    const record = JSON.parse(readFileSync(join(artifactDir, "review-record.json"), "utf8")) as { rounds: { headSha: string }[]; fixCyclesRun: number };
    expect(record.fixCyclesRun).toBe(rounds);
    // Every review judged a new commit.
    expect(new Set(record.rounds.map((entry) => entry.headSha)).size).toBe(rounds + 1);
    if (ending === "rejects") {
      // The job passes unapproved, so GitHub does not offer to review the same commit again.
      expect(last.outputs).toMatchObject({ outcome: "blocked", approved: "false", needs_fix: "false" });
      expect(last.res.stdout).toContain("::warning::The independent review did not approve this change");
      expect(last.res.stdout).toContain("Suggested fix: Add a short comment line");
      return;
    }
    expect(last.outputs.approved).toBe("true");
    expect(last.outputs.needs_fix).toBe("false");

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

    // Settle Ticket: the refused Publish blocks the ticket and says so once, and the next ticket can run.
    const settled = await settleTicket(
      github,
      { ticket_id: "7", tracker_config: JSON.stringify({ type: "github-issues" }) },
      { "engineer-claude": { result: "success", outputs: { approved: "true" } }, publish: FAILED, report: SKIPPED },
    );
    expect(settled.exitCode, settled.stdout + settled.stderr).toBe(0);
    expect(github.labelsOf(7)).toEqual(["factory:blocked", "factory:run", "ready-for-agent"]);
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]).toContain("**Publish** stage failed");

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

describe("live Engineer failure causes", () => {
  /** Runs Plan & Claim, then one live Engineer job as the workflow would, and returns everything it left behind. */
  const failEngineer = async (options: {
    readonly runtime?: FakeRuntimeOptions;
    readonly checkCommand?: string;
    readonly roleScope?: "all" | "implement";
    readonly env?: Record<string, string>;
    readonly beforeEngineer?: (artifactDir: string) => void;
  }) => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const scratch = makeTempDir("sandcastle-failure-kind-");
    const runtime = createFakeContainerRuntime(join(scratch, "runtime"), options.runtime ?? { images: ["sandbox:test"] });
    writeFileSync(
      join(project.repoDir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: { command: options.checkCommand ?? "sh check.sh", timeoutMs: 20_000 },
        verifiedCapabilities: { requireVerifiedModels: false },
        container: { image: "sandbox:test", egress: { profile: "unrestricted" } },
      }),
    );
    await sh(["add", "sandcastle-runner.config.json"], project.repoDir);
    await sh(["commit", "--quiet", "-m", "Add runner config"], project.repoDir);
    await sh(["push", "--quiet", "origin", "HEAD:refs/heads/main"], project.repoDir);
    const github = createFakeGitHub(project, await sh(["rev-parse", "HEAD"], project.repoDir));
    const artifactDir = join(scratch, "artifacts");
    const planned = await planAndClaim(project, github, artifactDir, { "INPUT_CONFIG-PATH": "sandcastle-runner.config.json" });
    expect(planned.result.exitCode, planned.result.stdout).toBe(0);
    options.beforeEngineer?.(artifactDir);

    const cwd = join(scratch, "empty");
    mkdirSync(cwd);
    const diagnosticsDir = join(scratch, "diagnostics");
    const outFile = join(scratch, "out.txt");
    const summaryFile = join(scratch, "summary.md");
    writeFileSync(outFile, "");
    writeFileSync(summaryFile, "");
    const result = await runActionStage({
      cwd,
      env: {
        PATH: runtime.path,
        HOME: scratch,
        INPUT_STAGE: "engineer",
        INPUT_MODE: "live",
        "INPUT_ROLE-SCOPE": options.roleScope ?? "all",
        INPUT_PROVIDER: "claude-code",
        "INPUT_PLAN-PATH": join(artifactDir, "delivery-plan.json"),
        "INPUT_ARTIFACT-DIR": artifactDir,
        "INPUT_DIAGNOSTICS-DIR": diagnosticsDir,
        GITHUB_ACTIONS: "true",
        GITHUB_OUTPUT: outFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        SANDCASTLE_PROVIDER_MODE: "live",
        SANDCASTLE_CLAUDE_API_KEY: CLAUDE_KEY,
        ...options.env,
      },
    });
    const outputs = parseGitHubOutputs(readFileSync(outFile, "utf8"));
    return { result, outputs, summary: readFileSync(summaryFile, "utf8"), runtime, diagnosticsDir, github, planOutputs: planned.outputs };
  };

  it.each(["all", "implement"] as const)(
    "refuses a missing provider secret before it touches the container runtime, the image, or the bundle (scope %s)",
    async (roleScope) => {
      const { result, outputs, summary, runtime, diagnosticsDir, github, planOutputs } = await failEngineer({
        roleScope,
        env: { SANDCASTLE_CLAUDE_API_KEY: "" },
        // Any of these would produce another failure if the job got that far.
        runtime: { down: ["docker"], images: [], pullBehaviour: "fail" },
        beforeEngineer: (artifactDir) => {
          rmSync(join(artifactDir, "repo-base.bundle"));
        },
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('finished with outcome "refused"');
      expect(outputs).toEqual({
        fix_cycles_run: "0",
        outcome: "refused",
        approved: "false",
        needs_fix: "false",
        checkpoint_path: "",
        failure_kind: "preflight-access",
      });
      expect(summary).toContain('the preflight stopped at "access"');
      expect(summary).toContain("SANDCASTLE_CLAUDE_API_KEY");
      expect(runtime.pulls()).toEqual([]);
      expect(runtime.containers()).toEqual([]);
      const metrics = JSON.parse(readFileSync(join(diagnosticsDir, "stage-metrics.json"), "utf8")) as unknown[];
      expect(metrics).toEqual([expect.objectContaining({ stage: "preflight", status: "failed", detail: "refused at access" })]);

      const settled = await settleTicket(github, planOutputs, {
        "engineer-claude": { result: "failure", outputs },
        publish: SKIPPED,
        report: SKIPPED,
      });
      expect(settled.exitCode, settled.stdout).toBe(0);
      expect(github.comments).toHaveLength(1);
      expect(github.comments[0]).toContain("a required provider credential is missing or invalid");
      expect(github.comments[0]).not.toContain("SANDCASTLE_CLAUDE_API_KEY");
    },
    60_000,
  );

  it.each([
    ["docker-unavailable", "failed", { runtime: { down: ["docker"] } }],
    ["image-pull", "failed", { runtime: { images: [], pullBehaviour: "fail" } }],
    ["failed", "failed", { beforeEngineer: (artifactDir: string) => { rmSync(join(artifactDir, "repo-base.bundle")); } }],
    ["blocked", "blocked", { runtime: { images: ["sandbox:test"], behaviour: "blocked" } }],
    ["check-failed", "blocked", { checkCommand: "exit 3" }],
  ] as const)("reports %s", async (kind, outcome, options) => {
    const { result, outputs } = await failEngineer(options);
    expect(result.exitCode, result.stdout).toBe(1);
    expect(outputs).toMatchObject({ outcome, approved: "false", failure_kind: kind });
  }, 60_000);

  it("reports no cause when the job succeeds", async () => {
    const { result, outputs } = await failEngineer({ roleScope: "implement" });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(outputs).toMatchObject({ outcome: "ready-for-review", failure_kind: "" });
  }, 60_000);
});

describe("live Settle Ticket", () => {
  const claimed = async () => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const github = createFakeGitHub(project, await sh(["rev-parse", "HEAD"], project.repoDir));
    const artifactDir = makeTempDir("sandcastle-settle-plan-");
    const { result, outputs } = await planAndClaim(project, github, artifactDir);
    expect(result.exitCode, result.stdout).toBe(0);
    expect(github.labelsOf(7)).toContain("factory:implementing");
    return { project, github, outputs };
  };
  const ENGINEER_FAILED = { "engineer-claude": FAILED, publish: SKIPPED, report: SKIPPED };

  it("blocks a failed delivery with one comment, then lets the queue pick the next ticket", async () => {
    const { project, github, outputs } = await claimed();
    const settled = await settleTicket(github, outputs, ENGINEER_FAILED);
    expect(settled.exitCode, settled.stdout).toBe(0);
    expect(github.labelsOf(7)).toEqual(["factory:blocked", "factory:run", "ready-for-agent"]);
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]).toContain("**Engineer** stage failed");
    expect(github.comments[0]).toContain(`https://github.com/${REPO}/actions/runs/1001/attempts/1`);

    const next = await planAndClaim(project, github, makeTempDir("sandcastle-settle-next-"));
    expect(next.outputs).toMatchObject({ should_run: "true", ticket_id: "8" });
  }, 60_000);

  it("moves blocked to awaiting-human when failed jobs are re-run and succeed", async () => {
    const { github, outputs } = await claimed();
    const first = await settleTicket(github, outputs, { publish: PUBLISHED, report: FAILED });
    expect(first.exitCode).toBe(0);
    expect(github.labelsOf(7)).toContain("factory:blocked");
    expect(github.comments[0]).toContain(`https://github.com/${REPO}/pull/41`);

    // A repeated failure leaves the same label.
    expect((await settleTicket(github, outputs, { publish: PUBLISHED, report: FAILED })).exitCode).toBe(0);
    expect(github.labelsOf(7)).toEqual(["factory:blocked", "factory:run", "ready-for-agent"]);

    const retried = await settleTicket(github, outputs, { publish: PUBLISHED, report: { result: "success", outputs: {} } });
    expect(retried.exitCode).toBe(0);
    expect(github.labelsOf(7)).toEqual(["factory:awaiting-human", "factory:run", "ready-for-agent"]);
  }, 60_000);

  it("fails and names the ticket and label when GitHub refuses the label write", async () => {
    const { github, outputs } = await claimed();
    github.refuse.labels = true;
    const blocked = await settleTicket(github, outputs, ENGINEER_FAILED);
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stdout).toMatch(/::error::.*#7.*factory:blocked.*HTTP 403/);
    // The ticket still gets the explanation, which asks for the label by hand.
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]).toContain("could **not** label");

    const success = await settleTicket(github, outputs, { publish: PUBLISHED, report: { result: "success", outputs: {} } });
    expect(success.exitCode).toBe(1);
    expect(success.stdout).toMatch(/::error::.*#7.*factory:awaiting-human/);
  }, 60_000);

  it("warns, but does not fail, when the label changed and only the comment was refused", async () => {
    const { github, outputs } = await claimed();
    github.refuse.comments = true;
    const settled = await settleTicket(github, outputs, ENGINEER_FAILED);
    expect(settled.exitCode).toBe(0);
    expect(settled.stdout).toMatch(/::warning::.*#7.*comment.*HTTP 403/);
    expect(github.labelsOf(7)).toContain("factory:blocked");
  }, 60_000);

  it("uses the consumer's own label names from the Plan & Claim outputs", async () => {
    const { github, outputs } = await claimed();
    const tracker = JSON.stringify({ ...(JSON.parse(outputs.tracker_config ?? "") as object), labels: { blocked: "stuck" } });
    expect((await settleTicket(github, { ...outputs, tracker_config: tracker }, ENGINEER_FAILED)).exitCode).toBe(0);
    expect(github.labelsOf(7)).toContain("stuck");
  }, 60_000);

  it("names the ticket when the token or the job outputs it needs are missing", async () => {
    const { github, outputs } = await claimed();
    for (const env of [{ GITHUB_TOKEN: "" }, { "INPUT_TRACKER-CONFIG": "" }, { "INPUT_JOB-RESULTS": "{" }]) {
      const settled = await settleTicket(github, outputs, ENGINEER_FAILED, env);
      expect(settled.exitCode).toBe(1);
      expect(settled.stdout).toMatch(/::error::.*#7.*factory:blocked/);
    }
  }, 60_000);

  it("writes nothing in simulated mode or for a local-markdown tracker", async () => {
    const { github, outputs } = await claimed();
    const before = github.requests.length;
    const simulated = await settleTicket(github, outputs, ENGINEER_FAILED, { INPUT_MODE: "simulated" });
    expect(simulated.exitCode).toBe(0);
    expect(simulated.stdout).toContain("factory:blocked");
    expect(simulated.stdout).toContain("**Engineer** stage failed");

    const local = await settleTicket(github, { ...outputs, tracker_config: '{"type":"local-markdown"}' }, ENGINEER_FAILED);
    expect(local.exitCode).toBe(0);
    expect(local.stdout).toMatch(/::notice::.*local-markdown/);
    expect(github.requests).toHaveLength(before);
  }, 60_000);

  it("does not claim the ticket when Plan & Claim cannot prepare the plan for Engineer", async () => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const github = createFakeGitHub(project, await sh(["rev-parse", "HEAD"], project.repoDir));
    // The checkout is ahead of the base GitHub reports, so the base bundle is refused.
    writeFileSync(join(project.repoDir, "unpushed.txt"), "x\n");
    await sh(["add", "unpushed.txt"], project.repoDir);
    await sh(["commit", "--quiet", "-m", "Unpushed"], project.repoDir);
    const { result } = await planAndClaim(project, github, makeTempDir("sandcastle-settle-unclaimed-"));
    expect(result.exitCode).toBe(1);
    expect(github.labelsOf(7)).toEqual(["factory:run", "ready-for-agent"]);
  }, 60_000);

  describe("Linear tracker PR attachment", () => {
    const LINEAR_API_KEY = "dummy-linear-settle-api-key";
    const LINEAR_TRACKER_CONFIG = JSON.stringify({ type: "linear", teamKey: "ENG" });
    const PR_URL = `https://github.com/${REPO}/pull/41`;

    const settleLinear = async (
      linear: ReturnType<typeof createFakeLinearServer>,
      ticketId: string,
      jobResults: Record<string, unknown>,
    ) => {
      const outputDir = makeTempDir("sandcastle-linear-settle-");
      const outputFile = join(outputDir, "github-output.txt");
      writeFileSync(outputFile, "", "utf8");
      const result = await runActionStage({
        cwd: outputDir,
        fetchFn: linear.fetchFn,
        env: {
          INPUT_STAGE: "settle",
          INPUT_MODE: "live",
          INPUT_TICKET: ticketId,
          "INPUT_TRACKER-CONFIG": LINEAR_TRACKER_CONFIG,
          "INPUT_JOB-RESULTS": JSON.stringify(
            {
              "plan-claim": {
                result: "success",
                outputs: { should_run: "true", ticket_id: ticketId, branch: `factory/issue-${ticketId}` },
              },
              ...jobResults,
            },
            null,
            2,
          ),
          GITHUB_ACTIONS: "true",
          GITHUB_REPOSITORY: REPO,
          GITHUB_RUN_ID: "1001",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_OUTPUT: outputFile,
          LINEAR_API_KEY,
        },
      });
      return { result, outputText: readFileSync(outputFile, "utf8") };
    };

    it("idempotently attaches the Runner PR URL via internal UUID on awaiting-human with zero comments", async () => {
      const linear = createFakeLinearServer(
        [
          {
            id: "ENG-7",
            uuid: "uuid-linear-eng-7",
            title: "Ship Linear parity",
            labels: ["ready-for-agent", "factory:run", "factory:implementing"],
          },
        ],
        { apiKey: LINEAR_API_KEY, teamKey: "ENG" },
      );

      const first = await settleLinear(linear, "ENG-7", {
        publish: PUBLISHED,
        report: { result: "success", outputs: {} },
      });
      expect(first.result.exitCode, first.result.stdout).toBe(0);
      expect(first.result.stdout).toContain(`Attached pull request ${PR_URL} to ticket ENG-7.`);
      expect(first.outputText).toContain("outcome<<SANDCASTLE_EOF\nawaiting-human\n");
      expect(linear.issuesById.get("ENG-7")?.labels.map((l) => l.name)).toEqual([
        "ready-for-agent",
        "factory:run",
        "factory:awaiting-human",
      ]);
      expect(linear.issuesById.get("ENG-7")?.attachments).toHaveLength(1);
      expect(linear.issuesById.get("ENG-7")?.attachments[0]?.url).toBe(PR_URL);
      expect(linear.issuesById.get("ENG-7")?.comments).toEqual([]);

      const firstAttachmentId = linear.issuesById.get("ENG-7")?.attachments[0]?.id;
      const createCalls = linear.mutations.filter((m) => m.operation === "CreateAttachment");
      expect(createCalls).toHaveLength(1);
      expect(createCalls[0]?.variables).toEqual({
        issueId: "uuid-linear-eng-7",
        url: PR_URL,
        title: "Pull Request #41",
      });

      // Re-settling the same ticket (e.g. after Restack or Formal Change Request repair) creates no duplicate attachment or comment.
      const second = await settleLinear(linear, "ENG-7", {
        publish: PUBLISHED,
        report: { result: "success", outputs: {} },
      });
      expect(second.result.exitCode, second.result.stdout).toBe(0);
      expect(linear.issuesById.get("ENG-7")?.attachments).toHaveLength(1);
      expect(linear.issuesById.get("ENG-7")?.attachments[0]?.id).toBe(firstAttachmentId);
      expect(linear.issuesById.get("ENG-7")?.comments).toEqual([]);
    });

    it("warns and preserves awaiting-human without blocking or failing when attachmentCreate fails transiently", async () => {
      const linear = createFakeLinearServer(
        [
          {
            id: "ENG-8",
            uuid: "uuid-linear-eng-8",
            title: "Transient attachment failure",
            labels: ["ready-for-agent", "factory:run", "factory:implementing"],
          },
        ],
        { apiKey: LINEAR_API_KEY, teamKey: "ENG", failAttachmentFor: ["ENG-8"] },
      );

      const settled = await settleLinear(linear, "ENG-8", {
        publish: PUBLISHED,
        report: { result: "success", outputs: {} },
      });
      expect(settled.result.exitCode, settled.result.stdout).toBe(0);
      expect(settled.result.stdout).toMatch(/::warning::.*ENG-8.*attaching pull request.*attachmentCreate failed/i);
      expect(settled.outputText).toContain("stage<<SANDCASTLE_EOF\nawaiting-human\n");
      expect(settled.outputText).toContain("outcome<<SANDCASTLE_EOF\nawaiting-human\n");
      expect(linear.issuesById.get("ENG-8")?.labels.map((l) => l.name)).toEqual([
        "ready-for-agent",
        "factory:run",
        "factory:awaiting-human",
      ]);
      expect(linear.issuesById.get("ENG-8")?.attachments).toEqual([]);
      expect(linear.issuesById.get("ENG-8")?.comments).toEqual([]);
    });

    it("keeps Blocked Handoff comments and fail-closed done-label protection unchanged", async () => {
      const linear = createFakeLinearServer(
        [
          {
            id: "ENG-9",
            uuid: "uuid-linear-eng-9",
            title: "Blocked ticket",
            labels: ["ready-for-agent", "factory:run", "factory:implementing"],
          },
          {
            id: "ENG-10",
            uuid: "uuid-linear-eng-10",
            title: "Already done ticket",
            labels: ["ready-for-agent", "factory:run", "factory:done"],
          },
        ],
        { apiKey: LINEAR_API_KEY, teamKey: "ENG" },
      );

      // Blocked delivery (even when PR was published but Report failed) posts a Handoff comment and attaches nothing.
      const blocked = await settleLinear(linear, "ENG-9", { publish: PUBLISHED, report: FAILED });
      expect(blocked.result.exitCode, blocked.result.stdout).toBe(0);
      expect(linear.issuesById.get("ENG-9")?.labels.map((l) => l.name)).toContain("factory:blocked");
      expect(linear.issuesById.get("ENG-9")?.comments).toHaveLength(1);
      expect(linear.issuesById.get("ENG-9")?.comments[0]?.body).toContain(PR_URL);
      expect(linear.issuesById.get("ENG-9")?.attachments).toEqual([]);

      // Fail-closed done-label mutation protection refuses stage change and skips attachment.
      const done = await settleLinear(linear, "ENG-10", {
        publish: PUBLISHED,
        report: { result: "success", outputs: {} },
      });
      expect(done.result.exitCode).toBe(1);
      expect(done.result.stdout).toMatch(/::error::.*ENG-10.*factory:done/);
      expect(linear.issuesById.get("ENG-10")?.labels.map((l) => l.name)).toEqual([
        "ready-for-agent",
        "factory:run",
        "factory:done",
      ]);
      expect(linear.issuesById.get("ENG-10")?.attachments).toEqual([]);
      expect(linear.issuesById.get("ENG-10")?.comments).toEqual([]);
    });
  });
});

describe("live Plan & Claim run-page summary when no ticket starts", () => {
  it("writes a run summary and warning naming the refused ticket, stays green, sanitises ticket text, and leaves the ticket untouched", async () => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const baseSha = await sh(["rev-parse", "HEAD"], project.repoDir);
    const github = createFakeGitHub(project, baseSha);

    // Put a secret and @mention in the requested ticket title, and fill all 3 stack slots so #7 is refused.
    const ticket7 = github.tickets.get(7);
    expect(ticket7).toBeDefined();
    if (ticket7 !== undefined) {
      ticket7.title = `Add greeting for @maintainer with ${PLAN_TOKEN} <details>spoof</details>`;
    }
    for (const [index, issueNumber] of [101, 102, 103].entries()) {
      github.pulls.push({
        number: 50 + index,
        html_url: `https://github.com/${REPO}/pull/${50 + index}`,
        state: "open",
        draft: false,
        title: `PR for #${issueNumber}`,
        body: "",
        created_at: `2026-12-1${index}T00:00:00Z`,
        head: { ref: `factory/issue-${issueNumber}`, sha: baseSha, repo: { full_name: REPO } },
        base: { ref: "main", sha: baseSha },
      });
    }

    const { result, outputs, summary, plan } = await planAndClaim(
      project,
      github,
      makeTempDir("sandcastle-plan-skip-"),
      { INPUT_TICKET: "7" },
    );

    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(outputs.should_run).toBe("false");
    expect(result.stdout).toMatch(/^::warning::#7 was requested but cannot run: 3 of 3 stacks are open/m);
    expect(summary).toContain("## Sandcastle plan & claim");
    expect(summary).toContain("No ticket was started.");
    expect(summary).toContain("#7");
    expect(summary).toContain("3 of 3 stacks are open");
    expect(summary).not.toContain(PLAN_TOKEN);
    expect(summary).not.toMatch(/(^|[^A-Za-z0-9_])@[A-Za-z0-9]/);
    expect(summary).not.toMatch(/<\/?\s*(?:details|summary)\b/i);
    expect(summary).toContain("[redacted]");
    expect(summary).toContain("@\u200bmaintainer");
    expect(plan?.shouldRun).toBe(false);
    expect(String(plan?.skipReason)).toContain("#7 was requested but cannot run");

    // Ticket gets zero comment or label mutations.
    expect(github.comments).toEqual([]);
    expect(github.labelsOf(7)).toEqual(["factory:run", "ready-for-agent"]);
    expect(github.requests.filter((r) => r.method !== "GET")).toEqual([]);
  }, 60_000);

  it("writes a plain note with no warning when no ticket was requested and the queue is empty", async () => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const baseSha = await sh(["rev-parse", "HEAD"], project.repoDir);
    const github = createFakeGitHub(project, baseSha);
    github.tickets.clear();

    const { result, outputs, summary, plan } = await planAndClaim(
      project,
      github,
      makeTempDir("sandcastle-plan-empty-"),
    );

    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(outputs.should_run).toBe("false");
    expect(result.stdout).not.toContain("::warning::");
    expect(summary).toContain("## Sandcastle plan & claim");
    expect(summary).toContain("No ticket was started.");
    expect(summary).toContain("The queue is empty");
    expect(plan?.shouldRun).toBe(false);
    expect(github.comments).toEqual([]);
    expect(github.requests.filter((r) => r.method !== "GET")).toEqual([]);
  }, 60_000);

  it("writes a plain queue breakdown with no warning when no ticket was requested and queued tickets are blocked", async () => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const baseSha = await sh(["rev-parse", "HEAD"], project.repoDir);
    const github = createFakeGitHub(project, baseSha);
    for (const ticket of github.tickets.values()) {
      ticket.labels.add("factory:blocked");
      ticket.title = `Blocked task for @ops with ${PLAN_TOKEN}`;
    }

    const { result, outputs, summary } = await planAndClaim(
      project,
      github,
      makeTempDir("sandcastle-plan-blocked-"),
    );

    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(outputs.should_run).toBe("false");
    expect(result.stdout).not.toContain("::warning::");
    expect(summary).toContain("No ticket was started.");
    expect(summary).toContain("### Queue");
    expect(summary).toContain("#7");
    expect(summary).toContain("factory-blocked");
    expect(summary).not.toContain(PLAN_TOKEN);
    expect(summary).not.toMatch(/(^|[^A-Za-z0-9_])@[A-Za-z0-9]/);
    expect(summary).toContain("@\u200bops");
    expect(github.comments).toEqual([]);
    expect(github.requests.filter((r) => r.method !== "GET")).toEqual([]);
  }, 60_000);
});

describe("live Plan & Claim on dependent tickets", () => {
  const setupDependentParentPr = async (options: {
    readonly approvalAppSlug?: string;
    readonly approvalCheckName?: string;
  } = {}) => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const mainSha = await sh(["rev-parse", "HEAD"], project.repoDir);

    // Create a real commit on parent branch `factory/issue-7` pushed to origin, while leaving repoDir on `main`.
    await sh(["checkout", "--quiet", "-b", "factory/issue-7"], project.repoDir);
    writeFileSync(join(project.repoDir, "parent.txt"), "from ticket 7\n");
    await sh(["add", "parent.txt"], project.repoDir);
    await sh(["commit", "--quiet", "-m", "Implement ticket 7"], project.repoDir);
    const parentHeadSha = await sh(["rev-parse", "HEAD"], project.repoDir);
    await sh(["push", "--quiet", "origin", "HEAD:refs/heads/factory/issue-7"], project.repoDir);
    await sh(["checkout", "--quiet", "main"], project.repoDir);
    await sh(["branch", "-D", "factory/issue-7"], project.repoDir);

    const github = createFakeGitHub(project, mainSha);
    github.tickets.get(7)?.labels.add("factory:awaiting-human");
    github.blockTicket(8, 7);
    github.pulls.push({
      number: 41,
      html_url: `https://github.com/${REPO}/pull/41`,
      state: "open",
      draft: false,
      title: "Add a greeting script (#7)",
      body: "Ref: #7",
      created_at: "2026-12-18T00:00:00Z",
      user: { login: "sandcastle-app[bot]" },
      head: { ref: "factory/issue-7", sha: parentHeadSha, repo: { full_name: REPO } },
      base: { ref: "main", sha: mainSha },
    });
    github.checkRuns.push(
      {
        id: 801,
        name: "CI",
        head_sha: parentHeadSha,
        external_id: null,
        status: "completed",
        conclusion: "success",
        app: { slug: "github-actions" },
      },
      {
        id: 802,
        name: options.approvalCheckName ?? "factory/independent-review",
        head_sha: parentHeadSha,
        external_id: `pr-41:${mainSha}`,
        status: "completed",
        conclusion: "success",
        app: { slug: options.approvalAppSlug ?? "sandcastle-review-app" },
      },
    );
    return { project, github, mainSha, parentHeadSha };
  };

  it("builds on an approved open parent pull request when review-app matches", async () => {
    const { project, github, parentHeadSha } = await setupDependentParentPr();
    const artifactDir = makeTempDir("sandcastle-stack-plan-");

    const { result, outputs } = await planAndClaim(project, github, artifactDir, {
      "INPUT_REVIEW-APP": "sandcastle-review-app",
    });

    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(outputs).toMatchObject({
      should_run: "true",
      ticket_id: "8",
      branch: "factory/issue-8",
      base_branch: "factory/issue-7",
      base_sha: parentHeadSha,
    });
    expect(github.labelsOf(8)).toContain("factory:implementing");

    const bundleHeads = await sh(["bundle", "list-heads", join(artifactDir, "repo-base.bundle")], project.repoDir);
    expect(bundleHeads).toContain(`${parentHeadSha} refs/heads/factory/issue-7`);
  }, 60_000);

  it("honors a custom review check name passed via check-name", async () => {
    const { project, github, parentHeadSha } = await setupDependentParentPr({
      approvalCheckName: "custom/independent-review",
    });
    const artifactDir = makeTempDir("sandcastle-stack-check-name-");

    const { result, outputs } = await planAndClaim(project, github, artifactDir, {
      "INPUT_REVIEW-APP": "sandcastle-review-app",
      "INPUT_CHECK-NAME": "custom/independent-review",
    });

    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(outputs).toMatchObject({
      should_run: "true",
      ticket_id: "8",
      base_branch: "factory/issue-7",
      base_sha: parentHeadSha,
    });
  }, 60_000);

  it("refuses to build on a parent pull request approved by a different App", async () => {
    const { project, github } = await setupDependentParentPr({ approvalAppSlug: "other-review-app" });
    const artifactDir = makeTempDir("sandcastle-stack-wrong-app-");

    const { result, outputs, plan } = await planAndClaim(project, github, artifactDir, {
      INPUT_TICKET: "8",
      "INPUT_REVIEW-APP": "sandcastle-review-app",
    });

    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(outputs.should_run).toBe("false");
    expect(String(plan?.skipReason)).toContain('ignored "factory/independent-review" from another App');
    expect(github.labelsOf(8)).toEqual(["factory:run", "ready-for-agent"]);
  }, 60_000);

  it("names the workflow review-app setting (not the CLI flag) when review-app is missing, with or without an explicit ticket", async () => {
    const { project, github } = await setupDependentParentPr();

    for (const extraEnv of [{ INPUT_TICKET: "8" }, {}] as const) {
      const artifactDir = makeTempDir("sandcastle-stack-missing-app-");
      const { result, outputs, plan } = await planAndClaim(project, github, artifactDir, extraEnv);

      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      expect(outputs.should_run).toBe("false");
      expect(String(plan?.skipReason)).toContain("review-app");
      expect(String(plan?.skipReason)).not.toContain("--review-app");
      expect(String(plan?.skipReason)).not.toContain("SANDCASTLE_REVIEW_APP");
      expect(github.labelsOf(8)).toEqual(["factory:run", "ready-for-agent"]);
    }
  }, 60_000);
});
