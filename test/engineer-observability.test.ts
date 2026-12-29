import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { finishEngineerJob } from "../src/action/engineer-result.ts";
import { runActionStage } from "../src/action/stages.ts";
import { git } from "../src/adapters/git.ts";
import { createTempProject } from "../src/adapters/temp-project.ts";
import {
  extractStreamProgress,
  formatElapsedDuration,
  formatGroupEnd,
  formatGroupStart,
  formatJsonlTranscriptLine,
  formatLiveProgressLine,
  renderStageSummaryTable,
  transcriptFileName,
} from "../src/core/engineer-observability.ts";
import { describeResult } from "../src/core/implement-scenarios.ts";
import { createFakeContainerRuntime } from "./helpers/fake-container-runtime.ts";

const REPO = "example-org/example-repo";
const CLAUDE_KEY = ["sk", "ant", "api03", "live-secret-token-99887766"].join("-");
const PLAN_TOKEN = "dummy-plan-app-token";
const HARNESS_WARNING = '[claude-code:unrecognized_model] {"model":"example-model","query_source":"sdk"}';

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

const createMinimalGitHub = (baseSha: string): typeof fetch => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const labels = new Set(["ready-for-agent", "factory:run"]);
  return (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(`/repos/${REPO}`, "");
    const issuePayload = {
      number: 7,
      title: "Add a greeting script",
      body: "Create greeting.sh printing hello.",
      state: "open",
      html_url: `https://github.com/${REPO}/issues/7`,
      repository_url: `https://api.github.com/repos/${REPO}`,
      parent_issue_url: null,
      sub_issues_summary: { total: 0, completed: 0, percent_completed: 0 },
      issue_dependencies_summary: { blocked_by: 0, total_blocked_by: 0, blocking: 0, total_blocking: 0 },
      labels: [...labels].map((name) => ({ name })),
    };
    if (method === "GET" && path === "") return Promise.resolve(json(200, { default_branch: "main", allow_auto_merge: false }));
    if (method === "GET" && path === "/branches/main/protection") {
      return Promise.resolve(
        json(200, {
          required_pull_request_reviews: { required_approving_review_count: 1 },
          enforce_admins: { enabled: true },
          allow_force_pushes: { enabled: false },
          allow_deletions: { enabled: false },
        }),
      );
    }
    if (method === "GET" && path === "/rules/branches/main") return Promise.resolve(json(200, []));
    if (method === "GET" && path === "/issues") return Promise.resolve(json(200, [issuePayload]));
    if (method === "GET" && path === "/issues/7") return Promise.resolve(json(200, issuePayload));
    if (method === "GET" && path === "/issues/7/dependencies/blocked_by") return Promise.resolve(json(200, []));
    if (method === "GET" && path === "/issues/7/dependencies/blocking") return Promise.resolve(json(200, []));
    if (method === "GET" && path === "/issues/7/sub_issues") return Promise.resolve(json(200, []));
    if (method === "GET" && path === "/issues/7/parent") return Promise.resolve(json(404, { message: "Not Found" }));
    if (method === "GET" && path === "/issues/7/comments") return Promise.resolve(json(200, []));
    if (method === "POST" && path === "/issues/7/labels") {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { labels?: string[] };
      for (const l of body.labels ?? []) labels.add(l);
      return Promise.resolve(json(200, [...labels].map((name) => ({ name }))));
    }
    if (method === "GET" && path === "/pulls") return Promise.resolve(json(200, []));
    if (method === "GET" && path === "/branches/main") return Promise.resolve(json(200, { name: "main", commit: { sha: baseSha } }));
    return Promise.resolve(json(404, { message: `Unhandled ${method} ${path}` }));
  };
};

describe("pure engineer observability helpers", () => {
  it("formats elapsed durations, groups, and command-safe redacted progress lines", () => {
    expect(formatElapsedDuration(0)).toBe("0.0s");
    expect(formatElapsedDuration(4_250)).toBe("4.3s");
    expect(formatElapsedDuration(784_000)).toBe("13m 04s");

    expect(formatGroupStart(`Preflight (secret ${CLAUDE_KEY})`, [CLAUDE_KEY])).toBe(
      "::group::Preflight (secret [redacted])\n",
    );
    expect(formatGroupEnd()).toBe("::endgroup::\n");

    // Untrusted output starting with `::` cannot spoof a GitHub Actions workflow command.
    const line = formatLiveProgressLine("implement", 12_300, `::error::leaked ${CLAUDE_KEY}\nnext`, [CLAUDE_KEY]);
    expect(line.startsWith("[implement +12.3s] ")).toBe(true);
    expect(line).not.toContain(CLAUDE_KEY);
    expect(line).toContain("[redacted]");
    expect(line.trimEnd()).not.toContain("\n");
  });

  it("extracts concise redacted stream-json progress across all four harnesses", () => {
    const claudeTool = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", name: "Bash", input: { command: `curl -H "Authorization: Bearer ${CLAUDE_KEY}" https://example.com` } },
        ],
      },
    });
    const claudeLine = extractStreamProgress("claude-code", claudeTool, [CLAUDE_KEY]);
    expect(claudeLine).toContain("tool: Bash");
    expect(claudeLine).not.toContain(CLAUDE_KEY);
    expect(claudeLine).toContain("[redacted]");

    const claudeResult = JSON.stringify({ type: "result", subtype: "success", num_turns: 14, total_cost_usd: 0.4321 });
    expect(extractStreamProgress("claude-code", claudeResult, [])).toBe("result: success turns=14 cost=$0.4321");

    const codexCmd = JSON.stringify({
      type: "item.completed",
      item: { type: "command_execution", command: "npm test" },
    });
    expect(extractStreamProgress("codex", codexCmd, [])).toBe("tool: command npm test");

    const agyTool = JSON.stringify({ event: "tool_call", name: "read_file", args: { path: "src/index.ts" } });
    expect(extractStreamProgress("antigravity", agyTool, [])).toBe("tool: read_file src/index.ts");

    const ocTool = JSON.stringify({
      type: "tool_use",
      part: { tool: "edit", state: { input: { path: "src/app.ts" } } },
    });
    expect(extractStreamProgress("opencode", ocTool, [])).toBe("tool: edit src/app.ts");

    expect(extractStreamProgress("claude-code", "not json", [])).toBeUndefined();
  });

  it("reports long-running Claude tools and ignores malformed tool_progress events", () => {
    const progress = (fields: Record<string, unknown>): string | undefined =>
      extractStreamProgress("claude-code", JSON.stringify({ type: "tool_progress", ...fields }), [CLAUDE_KEY]);

    expect(progress({ tool_name: "Bash", elapsed_time_seconds: 30 })).toBe("Bash running (30s)");
    expect(progress({ tool_name: "Bash", elapsed_time_seconds: 240.4 })).toBe("Bash running (240s)");
    expect(progress({ tool_name: `mcp ${CLAUDE_KEY}`, elapsed_time_seconds: 30 })).toBe("mcp [redacted] running (30s)");

    expect(progress({})).toBeUndefined();
    expect(progress({ tool_name: "Bash" })).toBeUndefined();
    expect(progress({ tool_name: "Bash", elapsed_time_seconds: "30" })).toBeUndefined();
    expect(progress({ tool_name: "Bash", elapsed_time_seconds: -1 })).toBeUndefined();
    expect(progress({ tool_name: "  ", elapsed_time_seconds: 30 })).toBeUndefined();
    expect(progress({ tool_name: 7, elapsed_time_seconds: 30 })).toBeUndefined();
  });

  it("keeps JSON object transcript lines byte-for-byte and wraps everything else", () => {
    for (const line of [
      '{ "type":"assistant",  "n":1.0, "text":"\\u001b[31mred\\u001b[0m caf\\u00e9 a\\/b" }',
      '{"type":"result"}\r',
    ]) {
      expect(formatJsonlTranscriptLine(line, [CLAUDE_KEY])).toBe(line);
    }
    for (const line of [HARNESS_WARNING, "plain \"quoted\" \\ text", '{"type":"assis', "[1,2]", "42", "null", '"text"']) {
      expect(JSON.parse(formatJsonlTranscriptLine(line, []))).toEqual({ type: "runner.non_json_line", text: line });
    }
  });

  it("redacts secrets in transcript lines however JSON escapes them, and always emits a JSON object", () => {
    const awkward = 'pa"ss\\word\nwith-newline';
    const secrets = [CLAUDE_KEY, awkward, "123456789"];
    const parse = (line: string): unknown => JSON.parse(formatJsonlTranscriptLine(line, secrets));

    expect(parse(`error: bad key ${CLAUDE_KEY}`)).toEqual({ type: "runner.non_json_line", text: "error: bad key [redacted]" });
    // Escaped once inside a non-JSON line, once inside an object, and twice inside JSON quoted by an object.
    expect(parse(`warn ${JSON.stringify({ a: awkward })}`)).toEqual({
      type: "runner.non_json_line",
      text: 'warn {"a":"[redacted]"}',
    });
    expect(parse(JSON.stringify({ a: awkward }))).toEqual({ a: "[redacted]" });
    expect(parse(JSON.stringify({ a: JSON.stringify({ b: awkward }) }))).toEqual({ a: '{"b":"[redacted]"}' });
    expect(parse(JSON.stringify({ [awkward]: [awkward] }))).toEqual({ "[redacted]": ["[redacted]"] });
    // An alternative escape spelling, which no literal search of the raw line can find.
    expect(parse(`{"a":"\\u0073${CLAUDE_KEY.slice(1)}"}`)).toEqual({ a: "[redacted]" });
    // The `n` of an escaped newline hides the word boundary of a token shape in the raw line.
    expect(parse(JSON.stringify({ a: `x\nghp_${"a1".repeat(12)}` }))).toEqual({ a: "x\n[redacted]" });
    // Redacting a bare number breaks the JSON, so the line is wrapped.
    expect(parse('{"id":123456789}')).toEqual({ type: "runner.non_json_line", text: '{"id":[redacted]}' });
  });

  it("generates chronological transcript filenames and renders a redacted stage summary table", () => {
    expect(transcriptFileName("image-pull", 0)).toBe("00-image-pull.log");
    expect(transcriptFileName("preflight", 0, "implement")).toBe("00-preflight-implement.jsonl");
    expect(transcriptFileName("implement", 1)).toBe("01-implement.jsonl");
    expect(transcriptFileName("check", 2)).toBe("02-check.log");
    expect(transcriptFileName("review", 3, "1")).toBe("03-review-1.jsonl");
    expect(transcriptFileName("fix", 4, "1")).toBe("04-fix-1.jsonl");
    expect(transcriptFileName("pr-writer", 5)).toBe("05-pr-writer.jsonl");

    const table = renderStageSummaryTable(
      [
        { stage: "image-pull", label: "image-pull", status: "ok", durationMs: 1_500 },
        {
          stage: "implement",
          label: "implement",
          status: "ok",
          durationMs: 125_000,
          harness: "claude-code",
          modelId: "claude-sonnet-5-6",
          turns: 12,
          usage: {
            inputTokens: 1000,
            outputTokens: 250,
            cacheReadInputTokens: 500,
            cacheCreationInputTokens: 42_000,
            totalTokens: 43_750,
            reportedCostUsd: 0.45,
          },
        },
        { stage: "check", label: "check", status: "ok", durationMs: 10_000 },
      ],
      [CLAUDE_KEY],
    );
    expect(table).toContain("### Stage timing & usage");
    expect(table).toContain("| implement | `claude-sonnet-5-6` | ok | 2m 05s | 12 | 1,000 | 250 | 500 | 42,000 | $0.4500 |");
    expect(table).toContain("| Cache Read | Cache Write | Cost (USD) |");
    expect(table).toContain("| check | — | ok | 10.0s | — | — | — | — | — | — |");
    expect(table).toContain("| **Total** | — | — | **2m 17s** | **12** | **1,000** | **250** | **500** | **42,000** | **$0.4500** |");
  });
});

describe("split-stage refusal wording", () => {
  const refusedResult = {
    outcome: "refused" as const,
    ticketId: "ENG-117",
    displayId: "ENG-117",
    stage: "preflight" as const,
    reasons: ["the preflight stopped at \"probe\": implement: timeout"],
  };

  it("keeps 'before any claim' wording for single-process runs and clarifies split-stage CI settlement in Engineer", () => {
    const singleProcess = describeResult(refusedResult, []).join("\n");
    expect(singleProcess).toContain("before any claim. Nothing was labelled, commented on, or pushed.");

    const summaryPath = join(makeTempDir("sandcastle-eng-summary-"), "summary.md");
    writeFileSync(summaryPath, "", "utf8");
    const jobResult = finishEngineerJob({
      result: refusedResult,
      roleScope: "all",
      env: { GITHUB_STEP_SUMMARY: summaryPath },
      secrets: [],
    });

    expect(jobResult.exitCode).toBe(1);
    expect(jobResult.stdout).not.toContain("before any claim");
    expect(jobResult.stdout).toContain("already claimed by Plan & Claim");
    expect(jobResult.stdout).toContain("Settle Ticket will label it `factory:blocked`");
    expect(readFileSync(summaryPath, "utf8")).toContain("Settle Ticket will label it `factory:blocked`");
  });
});

describe("live Engineer pre-pull, live streaming, and separate redacted diagnostic transcripts", () => {
  it("pre-pulls missing container.image, streams ::group:: progress, writes redacted transcripts to separate diagnosticsDir, and emits a stage table", async () => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const scratch = makeTempDir("sandcastle-obs-e2e-");
    const runtimeRoot = join(scratch, "runtime");
    // Empty `images: []` simulates a cold GitHub Actions VM without the sandbox image cached locally.
    const runtime = createFakeContainerRuntime(runtimeRoot, {
      images: [],
      harnessStderr: [HARNESS_WARNING, `debug: using key ${CLAUDE_KEY}`],
    });

    writeFileSync(
      join(project.repoDir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: { command: "sh check.sh", timeoutMs: 20_000 },
        verifiedCapabilities: { requireVerifiedModels: false },
        container: { image: "ghcr.io/example/sandbox:1.0", egress: { profile: "unrestricted" } },
      }),
    );
    await sh(["add", "sandcastle-runner.config.json"], project.repoDir);
    await sh(["commit", "--quiet", "-m", "Add config"], project.repoDir);
    await sh(["push", "--quiet", "origin", "HEAD:refs/heads/main"], project.repoDir);
    const baseSha = await sh(["rev-parse", "HEAD"], project.repoDir);

    const artifactDir = join(scratch, "engineer-artifacts");
    const diagnosticsDir = join(scratch, "engineer-diagnostics");
    const planOut = join(scratch, "plan-out.txt");
    writeFileSync(planOut, "");

    const planned = await runActionStage({
      cwd: project.repoDir,
      fetchFn: createMinimalGitHub(baseSha),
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
        GITHUB_RUN_ID: "obs-run-1",
        GITHUB_OUTPUT: planOut,
        GITHUB_TOKEN: PLAN_TOKEN,
      },
    });
    expect(planned.exitCode, planned.stdout + planned.stderr).toBe(0);

    const engCwd = join(scratch, "empty-engineer");
    mkdirSync(engCwd);
    const engOut = join(scratch, "eng-out.txt");
    const engSummary = join(scratch, "eng-summary.md");
    writeFileSync(engOut, "");
    writeFileSync(engSummary, "");
    const streamedChunks: string[] = [];

    const engineered = await runActionStage({
      cwd: engCwd,
      writeLog: (chunk) => {
        streamedChunks.push(chunk);
      },
      env: {
        PATH: runtime.path,
        HOME: scratch,
        INPUT_STAGE: "engineer",
        INPUT_MODE: "live",
        "INPUT_ROLE-SCOPE": "all",
        INPUT_PROVIDER: "claude-code",
        "INPUT_PLAN-PATH": join(artifactDir, "delivery-plan.json"),
        "INPUT_ARTIFACT-DIR": artifactDir,
        "INPUT_DIAGNOSTICS-DIR": diagnosticsDir,
        GITHUB_ACTIONS: "true",
        GITHUB_OUTPUT: engOut,
        GITHUB_STEP_SUMMARY: engSummary,
        SANDCASTLE_PROVIDER_MODE: "live",
        SANDCASTLE_CLAUDE_API_KEY: CLAUDE_KEY,
        SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: "",
      },
    });

    expect(engineered.exitCode, engineered.stdout + engineered.stderr).toBe(0);
    // Pre-pulled image once before preflight
    expect(runtime.pulls()).toEqual(["ghcr.io/example/sandbox:1.0"]);

    // Live streamed logs contain collapsible groups and concise progress with zero leaked secrets
    const liveLog = streamedChunks.join("");
    expect(liveLog).toContain("::group::Image pull (ghcr.io/example/sandbox:1.0)");
    expect(liveLog).toContain("::group::Preflight: implement");
    expect(liveLog).toContain("::group::implement (claude-code / claude-opus-5-5)");
    expect(liveLog).toContain("::group::check (sh check.sh)");
    expect(liveLog).toContain("::group::review #1 (claude-code / claude-fable-5-2)");
    expect(liveLog).toContain("::group::pr-writer (claude-code / claude-haiku-5-5)");
    expect(liveLog).toContain("::endgroup::");
    expect(liveLog).not.toContain(CLAUDE_KEY);

    // Stage timing & usage table appears in both stdout and GITHUB_STEP_SUMMARY
    expect(engineered.stdout).toContain("### Stage timing & usage");
    expect(readFileSync(engSummary, "utf8")).toContain("### Stage timing & usage");

    // Separate diagnostics directory contains redacted per-stage transcripts and summary
    const diagFiles = readdirSync(diagnosticsDir).sort();
    expect(diagFiles).toEqual(
      expect.arrayContaining([
        "00-image-pull.log",
        "00-preflight-implement.jsonl",
        "00-preflight-review.jsonl",
        "00-preflight-pr-writer.jsonl",
        "01-implement.jsonl",
        "02-check.log",
        "03-review-1.jsonl",
        "04-pr-writer.jsonl",
        "stage-metrics.json",
        "stage-summary.md",
      ]),
    );
    // Deduplicated fix probe never created a redundant 00-preflight-fix.jsonl transcript
    expect(diagFiles).not.toContain("00-preflight-fix.jsonl");

    // Strict redaction and boundary isolation: zero secrets in any diagnostic file, and zero transcripts in artifactDir
    for (const file of diagFiles) {
      expect(readFileSync(join(diagnosticsDir, file), "utf8")).not.toContain(CLAUDE_KEY);
    }
    // Harness stderr shares the container stream, yet every `.jsonl` line is still a JSON object.
    const jsonlFiles = diagFiles.filter((file) => file.endsWith(".jsonl"));
    for (const file of jsonlFiles) {
      const events = readFileSync(join(diagnosticsDir, file), "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; text?: string });
      expect(events.filter((event) => event.type === "runner.non_json_line").map((event) => event.text), file).toEqual([
        HARNESS_WARNING,
        "debug: using key [redacted]",
      ]);
      expect(events.map((event) => event.type), file).toEqual(expect.arrayContaining(["system", "assistant", "result"]));
    }
    // `.log` transcripts stay plain text.
    expect(readFileSync(join(diagnosticsDir, "00-image-pull.log"), "utf8")).toContain("Pulling ghcr.io/example/sandbox:1.0\n");

    const metrics = JSON.parse(readFileSync(join(diagnosticsDir, "stage-metrics.json"), "utf8")) as {
      stage: string;
      durationMs: number;
    }[];
    expect(new Set(metrics.map((metric) => metric.stage))).toEqual(
      new Set(["image-pull", "preflight", "implement", "check", "review", "pr-writer"]),
    );
    expect(metrics.filter((metric) => !Number.isInteger(metric.durationMs))).toEqual([]);

    const artifactFiles = readdirSync(artifactDir);
    expect(artifactFiles.filter((f) => f.endsWith(".jsonl") || f.endsWith(".log") || f.startsWith("stage-"))).toEqual([]);
  });

  it("fails closed when image pre-pull fails or when diagnosticsDir overlaps artifactDir", async () => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const scratch = makeTempDir("sandcastle-obs-fail-");
    const runtimeRoot = join(scratch, "runtime");
    const runtime = createFakeContainerRuntime(runtimeRoot, { images: [], pullBehaviour: "fail" });

    writeFileSync(
      join(project.repoDir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: { command: "sh check.sh", timeoutMs: 20_000 },
        verifiedCapabilities: { requireVerifiedModels: false },
        container: { image: "ghcr.io/example/missing:1.0", egress: { profile: "unrestricted" } },
      }),
    );
    await sh(["add", "sandcastle-runner.config.json"], project.repoDir);
    await sh(["commit", "--quiet", "-m", "Add config"], project.repoDir);
    await sh(["push", "--quiet", "origin", "HEAD:refs/heads/main"], project.repoDir);
    const baseSha = await sh(["rev-parse", "HEAD"], project.repoDir);

    const artifactDir = join(scratch, "engineer-artifacts");
    const diagnosticsDir = join(scratch, "engineer-diagnostics");
    const planOut = join(scratch, "plan-out.txt");
    writeFileSync(planOut, "");

    const planned = await runActionStage({
      cwd: project.repoDir,
      fetchFn: createMinimalGitHub(baseSha),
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
        GITHUB_RUN_ID: "obs-run-2",
        GITHUB_OUTPUT: planOut,
        GITHUB_TOKEN: PLAN_TOKEN,
      },
    });
    expect(planned.exitCode).toBe(0);

    const engCwd = join(scratch, "empty-engineer");
    mkdirSync(engCwd);

    // 1. Overlapping diagnosticsDir inside artifactDir is refused fail-closed.
    const overlapping = await runActionStage({
      cwd: engCwd,
      env: {
        PATH: runtime.path,
        HOME: scratch,
        INPUT_STAGE: "engineer",
        INPUT_MODE: "live",
        "INPUT_ROLE-SCOPE": "all",
        INPUT_PROVIDER: "claude-code",
        "INPUT_PLAN-PATH": join(artifactDir, "delivery-plan.json"),
        "INPUT_ARTIFACT-DIR": artifactDir,
        "INPUT_DIAGNOSTICS-DIR": join(artifactDir, "diagnostics"),
        GITHUB_ACTIONS: "true",
        SANDCASTLE_PROVIDER_MODE: "live",
        SANDCASTLE_CLAUDE_API_KEY: CLAUDE_KEY,
      },
    });
    expect(overlapping.exitCode).toBe(1);
    expect(overlapping.stdout).toContain("must be separate from artifact directory");

    // 2. Pull failure fails closed with clear diagnostics and zero container runs.
    const pullFailed = await runActionStage({
      cwd: engCwd,
      env: {
        PATH: runtime.path,
        HOME: scratch,
        INPUT_STAGE: "engineer",
        INPUT_MODE: "live",
        "INPUT_ROLE-SCOPE": "all",
        INPUT_PROVIDER: "claude-code",
        "INPUT_PLAN-PATH": join(artifactDir, "delivery-plan.json"),
        "INPUT_ARTIFACT-DIR": artifactDir,
        "INPUT_DIAGNOSTICS-DIR": diagnosticsDir,
        GITHUB_ACTIONS: "true",
        SANDCASTLE_PROVIDER_MODE: "live",
        SANDCASTLE_CLAUDE_API_KEY: CLAUDE_KEY,
      },
    });
    expect(pullFailed.exitCode).toBe(1);
    expect(pullFailed.stdout).toContain("Failed to pull container image");
    expect(pullFailed.stdout).toContain("pull access denied");
    expect(runtime.containers()).toEqual([]);
    expect(existsSync(join(diagnosticsDir, "00-image-pull.log"))).toBe(true);
    expect(existsSync(join(diagnosticsDir, "stage-metrics.json"))).toBe(true);
  });
});
