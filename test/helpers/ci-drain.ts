/**
 * Plays whole runs of `.github/workflows/delivery.yml` against a real temporary
 * git remote and a stateful GitHub double. The workflow file itself decides which
 * jobs run and what each gets; every stage runs its real code. A `workflow_dispatch` that a run sends starts the next run.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { parse as parseYaml } from "yaml";
import { runActionStage } from "../../src/action/stages.ts";
import { git } from "../../src/adapters/git.ts";
import { createTempProject, ISOLATED_GIT_ENV, type TempProject } from "../../src/adapters/temp-project.ts";
import { runWorkflow, type WorkflowJob } from "./workflow-runner.ts";
import { createFakeContainerRuntime } from "./fake-container-runtime.ts";
import { createFakeGitHub, TEST_REPO, type FakeGitHub, type FixtureCheck, type FixtureIssue } from "./fake-github.ts";
import { createFakeLinearServer, type FakeLinearAttachment, type FakeLinearOptions, type FakeLinearServer } from "./fake-linear.ts";
import { LINEAR_KEY, type LinearSeed } from "./linear-on-github.ts";

const REVIEW_APP = "sandcastle-review-app";

const workflow = parseYaml(readFileSync(fileURLToPath(new URL("../../.github/workflows/delivery.yml", import.meta.url)), "utf8")) as {
  readonly on: { readonly workflow_call: { readonly inputs: Readonly<Record<string, { readonly default?: unknown }>> } };
  readonly jobs: Readonly<Record<string, WorkflowJob>>;
};

/** A `claude` and `codex` that builds `part-<issue>.txt`, and reviews as `script.json` says. It approves by default. */
const SCRIPTED_AGENT = String.raw`
const { readFileSync, writeFileSync, appendFileSync, existsSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { basename, join, dirname } = require("node:path");
const root = dirname(dirname(process.argv[1]));
const codex = basename(process.argv[1]) === "codex";
const args = process.argv.slice(2);
const model = args[args.indexOf(args.includes("--model") ? "--model" : "-m") + 1];
const prompt = readFileSync(0, "utf8");
const say = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const finish = (result) => {
  if (codex) {
    say({ type: "thread.started", thread_id: "scripted" });
    say({ type: "item.completed", item: { id: "item_0", type: "agent_message", model, text: result } });
    say({ type: "turn.completed", response: { model }, usage: { input_tokens: 50, output_tokens: 10 } });
    return;
  }
  say({ type: "assistant", message: { model, content: [{ type: "text", text: result }] } });
  say({
    type: "result", subtype: "success", is_error: false, result, total_cost_usd: 0.25,
    modelUsage: { [model]: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 5, cacheCreationInputTokens: 0, costUSD: 0.25 } },
  });
};
if (!codex) say({ type: "system", subtype: "init", model });
if (prompt.includes("SANDCASTLE-PREFLIGHT-OK")) { finish("SANDCASTLE-PREFLIGHT-OK"); process.exit(0); }
const mode = /Role: ([a-z-]+)/.exec(prompt)[1];
const issue = /factory\/issue-([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(prompt)[1];
const display = /^\d+$/.test(issue) ? "#" + issue : issue;
appendFileSync(join(root, "calls.jsonl"), JSON.stringify({ mode, issue, prompt }) + "\n");
const scriptFile = join(root, "script.json");
const script = JSON.parse(readFileSync(scriptFile, "utf8"));
if (script.crash.includes(mode + " " + issue)) process.exit(1);
const file = "part-" + issue + ".txt";
if (mode === "pr-writer") finish(JSON.stringify({
  title: "Deliver part " + issue + " (" + display + ")",
  body: [
    "## Why", "", "Part " + issue + " was missing. Ref: " + display + ".",
    "", "## What shipped", "", "- Part " + issue + " is now available.",
    "", "## Checks", "", "- Not checked: manual verification steps.",
    "", "## Test it yourself", "", "Covered by automated checks on branch \`factory/issue-" + issue + "\`.",
    "", "## Decisions needed", "", "None. This can merge once reviewed.",
    "", "## Risk", "", "**Door:** two-way. **Blast radius:** part-" + issue + ".txt only.",
  ].join("\n"),
}));
else if (mode === "review") {
  const decision = (script.reviews[issue] ?? []).shift() ?? "approve";
  writeFileSync(scriptFile, JSON.stringify(script));
  const prior = [...prompt.matchAll(/^- ID: (\S+) \|/gm)].map((match) => match[1]);
  finish(JSON.stringify({
    verdict: decision === "approve" ? "approve" : "request-changes",
    summary: "Scripted review.",
    findings: decision === "reject" && prior.length === 0
      ? [{ id: "F-1", axis: "correctness", severity: "blocking", file, line: 1, summary: "Needs another line", evidence: "Only one line is there", suggestedFix: "Add a line" }]
      : [],
    priorFindings: prior.map((id) => ({ id, status: decision === "approve" ? "fixed" : "still-open", evidence: file + ":1" })),
  }));
} else {
  writeFileSync(file, (existsSync(file) ? readFileSync(file, "utf8") : "") + mode + "\n");
  execFileSync("git", ["add", "--all"]);
  execFileSync("git", ["commit", "--quiet", "-m", (mode === "fix" ? "Fix" : "Build") + " part " + issue]);
  finish("Done.\n<promise>COMPLETE</promise>");
}
`;

/** Reads a `GITHUB_OUTPUT` file. */
export const readOutputs = (file: string): Record<string, string> =>
  Object.fromEntries(
    [...readFileSync(file, "utf8").matchAll(/^([\w-]+)<<(\S+)\n([\s\S]*?)\n?\2$/gm)].map((match) => [match[1] ?? "", match[3] ?? ""]),
  );

export interface JobRecord {
  readonly result: "success" | "failure" | "cancelled" | "skipped";
  readonly outputs: Readonly<Record<string, string>>;
  /** Standard output and the run summary. */
  readonly log: string;
}

export interface WorkflowRun {
  readonly inputs: Readonly<Record<string, string>> | null;
  readonly ticket: string | null;
  /** Every job of the workflow, by job ID. */
  readonly job: (id: string) => JobRecord;
  /** Jobs that started, in order. */
  readonly started: readonly string[];
  readonly artifacts: readonly string[];
}

export interface CiDrain {
  readonly project: TempProject;
  readonly github: FakeGitHub;
  /** Runs the workflow, then every run it started, and returns them in order. `null` inputs means a schedule started it. */
  readonly start: (inputs?: Readonly<Record<string, string>> | null) => Promise<readonly WorkflowRun[]>;
  /** Agent runs since the last read, such as `implement 1`. */
  readonly takeCalls: () => readonly string[];
  readonly prompts: (mode: string) => readonly string[];
  readonly reviewer: (issue: number, ...decisions: readonly ("approve" | "reject")[]) => void;
  /** Makes these agent runs exit with an error, such as `implement 1`. */
  readonly crash: (...calls: readonly string[]) => void;
  readonly pullOf: (issue: number) => number;
  readonly cleanup: () => void;
}

export interface CiDrainOptions {
  readonly stack?: Readonly<Record<string, unknown>>;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly ciChecks?: readonly FixtureCheck[];
  /** The `workflow_dispatch` inputs the calling workflow declares. */
  readonly declaredInputs?: readonly string[];
  /** Status GitHub gives to every dispatch, as for an App without the Actions permission. */
  readonly dispatchStatus?: number;
  /** False when the App has no Actions permission, so no token can be created. */
  readonly dispatchToken?: boolean;
  /** A separate provider writes the PR copy, from the approved artifact alone. Needs `split`. */
  readonly prWriter?: boolean;
  /** The delivery workflow's `stack-drain` input. On by default. */
  readonly stackDrain?: boolean;
  /** Claude writes the code and Codex reviews it, in separate jobs. */
  readonly split?: boolean;
  /** Ends these jobs of the first run this way, although they ran. */
  readonly interrupt?: Readonly<Record<string, "failure" | "cancelled">>;
}

const createCiDrain = async (issues: readonly FixtureIssue[], options: CiDrainOptions = {}): Promise<CiDrain> => {
  const project = await createTempProject();
  const runtimeRoot = join(project.root, "runtime");
  const runtime = createFakeContainerRuntime(runtimeRoot);
  for (const name of ["claude", "codex"]) {
    const program = join(runtimeRoot, "harness", name);
    writeFileSync(program, `#!${process.execPath}\n${SCRIPTED_AGENT}`);
    chmodSync(program, 0o755);
  }
  const scriptFile = join(runtimeRoot, "script.json");
  writeFileSync(scriptFile, JSON.stringify({ reviews: {}, crash: [] }));
  const editScript = (change: (script: { reviews: Record<string, string[]>; crash: string[] }) => void): void => {
    const script = JSON.parse(readFileSync(scriptFile, "utf8")) as { reviews: Record<string, string[]>; crash: string[] };
    change(script);
    writeFileSync(scriptFile, JSON.stringify(script));
  };

  await project.pushAsPerson(
    "main",
    "sandcastle-runner.config.json",
    JSON.stringify({
      schemaVersion: 1,
      prCopyMode: options.prWriter === true ? "llm" : "deterministic",
      checks: { command: "sh check.sh", timeoutMs: 20_000 },
      verifiedCapabilities: { requireVerifiedModels: false },
      container: { image: "sandbox:test", egress: { profile: "unrestricted" } },
      ...(options.split === true
        ? { roles: { implement: { preset: "claude-opus" }, fix: { preset: "claude-opus" }, review: { preset: "codex-astra" }, ...(options.prWriter === true ? { "pr-writer": { preset: "codex-luna" } } : {}) } }
        : {}),
      ...options.config,
      stack: { mode: "github-native", autoDrain: true, ...options.stack },
    }),
  );

  const github = createFakeGitHub(issues, {
    pageSize: 50,
    checkRunAppSlug: REVIEW_APP,
    ciChecks: options.ciChecks ?? [{ name: "ci/check", conclusion: "success" }],
    branchTip: (branch) => {
      const path = join(project.remoteDir, "refs", "heads", branch);
      return existsSync(path) ? readFileSync(path, "utf8").trim() : null;
    },
  });
  const declared = options.declaredInputs ?? ["issue", "mode", "drain-count"];
  /** The permissions every token of the last run was created with. */
  const tokens = new Map<string, Readonly<Record<string, string>>>();
  const sent: Readonly<Record<string, string>>[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const path = url.pathname.replace(`/repos/${TEST_REPO}`, "");
    const json = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status });
    if ((init?.method ?? "GET") === "GET") {
      if (path === "") return json(200, { default_branch: "main", allow_auto_merge: false });
      if (path === "/rules/branches/main") return json(200, []);
      if (path === "/branches/main/protection") {
        return json(200, {
          required_pull_request_reviews: { required_approving_review_count: 1 },
          enforce_admins: { enabled: true },
          allow_force_pushes: { enabled: false },
          allow_deletions: { enabled: false },
        });
      }
    }
    if (path === "/actions/workflows/sandcastle.yml/dispatches") {
      if (options.dispatchStatus !== undefined) return json(options.dispatchStatus, { message: "Resource not accessible by integration" });
      const { ref, inputs } = JSON.parse(init?.body as string) as { ref: string; inputs: Record<string, string> };
      const scopes = tokens.get(/(\S+)$/.exec(new Headers(init?.headers).get("authorization") ?? "")?.[1] ?? "");
      if (scopes?.["permission-actions"] !== "write" || ref !== "main") return json(403, { message: "Forbidden" });
      const unknown = Object.keys(inputs).filter((name) => !declared.includes(name));
      if (unknown.length > 0) return json(422, { message: `Unexpected inputs provided: ${JSON.stringify(unknown)}` });
      sent.push(inputs);
      return json(204, null);
    }
    return github.fetchFn(input, init);
  };

  let runs = 0;
  const runOnce = async (inputs: Readonly<Record<string, string>> | null, startedBy: string): Promise<WorkflowRun> => {
    const index = runs++;
    const root = mkdtempSync(join(project.root, `run-${String(index)}-`));
    const runId = String(1000 + index);
    const mode = inputs?.mode ?? "live";
    const common = {
      HOME: root,
      PATH: process.env.PATH ?? "",
      ...ISOLATED_GIT_ENV,
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: inputs === null ? "schedule" : "workflow_dispatch",
      GITHUB_REPOSITORY: TEST_REPO,
      GITHUB_ACTOR: startedBy,
      GITHUB_REF: "refs/heads/main",
      GITHUB_REF_PROTECTED: "true",
      GITHUB_RUN_ID: runId,
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_WORKFLOW_REF: `${TEST_REPO}/.github/workflows/sandcastle.yml@refs/heads/main`,
    };
    const workspace = join(root, "consumer");
    await git(["clone", "--quiet", project.remoteDir, workspace], { cwd: root, env: ISOLATED_GIT_ENV });

    const logs: Record<string, string> = {};
    const run = await runWorkflow({
      jobs: workflow.jobs,
      inputs: {
        ...Object.fromEntries(Object.entries(workflow.on.workflow_call.inputs).map(([name, input]) => [name, input.default])),
        // What the calling workflow in docs/native-stacks.md passes on.
        issue: inputs?.issue ?? "",
        mode,
        "stack-drain": options.stackDrain !== false,
        "review-app": REVIEW_APP,
      },
      github: { token: "dummy-default-token", event: inputs === null ? {} : { inputs } },
      secrets: { SANDCASTLE_CLAUDE_API_KEY: "dummy-live-claude-key", SANDCASTLE_CODEX_API_KEY: "dummy-live-codex-key" },
      scratch: root,
      ...(index === 0 && options.interrupt !== undefined ? { interrupt: options.interrupt } : {}),
      onToken: (jobId, settings) => {
        if (jobId === "stack-continue" && options.dispatchToken === false) return "";
        const token = `dummy-${jobId}-app-token`;
        tokens.set(token, settings);
        return token;
      },
      onAction: async ({ jobId, env }) => {
        if (jobId === "stack-record" && mode === "live" && !issues.some((issue) => github.labels(issue.number).includes("factory:implementing"))) {
          throw new Error("the ticket was released before its budget was saved");
        }
        const dir = mkdtempSync(join(root, `${jobId}-action-`));
        const outFile = join(dir, "out.txt");
        const summaryFile = join(dir, "summary.md");
        writeFileSync(outFile, "");
        writeFileSync(summaryFile, "");
        const empty = join(dir, "workspace");
        mkdirSync(empty);
        const done = await runActionStage({
          cwd: jobId === "plan-claim" ? workspace : empty,
          fetchFn,
          gitRemoteUrl: project.remoteDir,
          env: {
            ...common,
            ...(jobId.startsWith("engineer-") ? { PATH: runtime.path } : {}),
            GITHUB_OUTPUT: outFile,
            GITHUB_STEP_SUMMARY: summaryFile,
            ...env,
          },
        });
        logs[jobId] = `${logs[jobId] ?? ""}${done.stdout}${done.stderr}${readFileSync(summaryFile, "utf8")}`;
        return { ok: done.exitCode === 0, outputs: readOutputs(outFile) };
      },
    });
    const planned = run.results["plan-claim"]?.outputs ?? {};
    return {
      inputs,
      ticket: planned.should_run === "true" ? (planned.ticket_id ?? null) : null,
      started: run.started,
      artifacts: run.artifacts,
      job: (id) => {
        const job = run.results[id];
        if (job === undefined) throw new Error(`the workflow has no job ${id}`);
        return { ...job, log: `${logs[id] ?? ""}${run.errors.filter((error) => error.startsWith(`${id}:`)).join("\n")}` };
      },
    };
  };

  const calls = (): readonly { readonly mode: string; readonly issue: string; readonly prompt: string }[] => {
    const log = join(runtimeRoot, "calls.jsonl");
    return existsSync(log)
      ? readFileSync(log, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as { mode: string; issue: string; prompt: string })
      : [];
  };
  let taken = 0;

  return {
    project,
    github,
    start: async (inputs = { issue: "", mode: "live", "drain-count": "" }) => {
      const done: WorkflowRun[] = [];
      let nextInputs: Readonly<Record<string, string>> | null = inputs;
      let actor = "maintainer";
      do {
        if (done.length >= 25) throw new Error("the drain never stopped");
        done.push(await runOnce(nextInputs, actor));
        nextInputs = sent.shift() ?? null;
        actor = "sandcastle-app[bot]";
      } while (nextInputs !== null);
      return done;
    },
    takeCalls: () => {
      const all = calls();
      const labels = all.slice(taken).map((call) => `${call.mode} ${call.issue}`);
      taken = all.length;
      return labels;
    },
    prompts: (mode) => calls().filter((call) => call.mode === mode).map((call) => call.prompt),
    reviewer: (issue, ...decisions) => {
      editScript((script) => {
        script.reviews[String(issue)] = [...(script.reviews[String(issue)] ?? []), ...decisions];
      });
    },
    crash: (...names) => {
      editScript((script) => {
        script.crash = [...names];
      });
    },
    pullOf: (issue) => {
      const opened = github.mutations.filter((request) => request.method === "POST" && request.url.endsWith("/pulls"));
      const index = opened.findIndex((request) => (request.body as { readonly head?: string }).head === `factory/issue-${String(issue)}`);
      if (index < 0) throw new Error(`no PR was opened for issue ${String(issue)}`);
      return index + 1;
    },
    cleanup: project.cleanup,
  };
};

export type CreateCiDrain = (...args: Parameters<typeof createCiDrain>) => Promise<CiDrain>;

/** A test that gets its own `create`, so tests can run concurrently, and always cleans up after itself. */
export const ciDrainTest = test.extend<{ readonly create: CreateCiDrain }>({
  // eslint-disable-next-line no-empty-pattern -- Vitest reads a fixture's dependencies from this pattern.
  create: async ({}, use) => {
    const made: CiDrain[] = [];
    await use(async (...args) => {
      const ci = await createCiDrain(...args);
      made.push(ci);
      return ci;
    });
    for (const ci of made) ci.cleanup();
  },
});

export interface LinearCiDrainOptions extends CiDrainOptions {
  /** Tracker config written to `sandcastle-runner.config.json`. Defaults to single-switch `{ type: "linear" }`. */
  readonly tracker?: Readonly<Record<string, unknown>>;
  readonly linear?: Omit<FakeLinearOptions, "apiKey">;
}

export interface LinearCiDrain {
  readonly project: TempProject;
  readonly github: FakeGitHub;
  readonly linear: FakeLinearServer;
  /** Runs the workflow, then every follow-up run it started, in order. */
  readonly start: (inputs?: Readonly<Record<string, string>> | null) => Promise<readonly WorkflowRun[]>;
  /** Agent runs since the last read, such as `implement ENG-1`. */
  readonly takeCalls: () => readonly string[];
  readonly prompts: (mode: string) => readonly string[];
  readonly reviewer: (ticketId: string, ...decisions: readonly ("approve" | "reject")[]) => void;
  readonly crash: (...calls: readonly string[]) => void;
  readonly pullOf: (ticketId: string) => number;
  readonly labels: (ticketId: string) => readonly string[];
  readonly removeLabel: (ticketId: string, label: string) => void;
  readonly setLabels: (ticketId: string, labels: readonly string[]) => void;
  readonly attachments: (ticketId: string) => readonly FakeLinearAttachment[];
  readonly comments: (ticketId: string) => readonly string[];
  /** Every job ID that received `LINEAR_API_KEY` in its action environment. */
  readonly jobsWithLinearKey: ReadonlySet<string>;
  readonly cleanup: () => void;
}

const createLinearCiDrain = async (
  tickets: readonly LinearSeed[],
  options: LinearCiDrainOptions = {},
): Promise<LinearCiDrain> => {
  const project = await createTempProject();
  const runtimeRoot = join(project.root, "runtime");
  const runtime = createFakeContainerRuntime(runtimeRoot);
  for (const name of ["claude", "codex"]) {
    const program = join(runtimeRoot, "harness", name);
    writeFileSync(program, `#!${process.execPath}\n${SCRIPTED_AGENT}`);
    chmodSync(program, 0o755);
  }
  const scriptFile = join(runtimeRoot, "script.json");
  writeFileSync(scriptFile, JSON.stringify({ reviews: {}, crash: [] }));
  const editScript = (change: (script: { reviews: Record<string, string[]>; crash: string[] }) => void): void => {
    const script = JSON.parse(readFileSync(scriptFile, "utf8")) as { reviews: Record<string, string[]>; crash: string[] };
    change(script);
    writeFileSync(scriptFile, JSON.stringify(script));
  };

  await project.pushAsPerson(
    "main",
    "sandcastle-runner.config.json",
    JSON.stringify({
      schemaVersion: 1,
      tracker: options.tracker ?? { type: "linear" },
      prCopyMode: options.prWriter === true ? "llm" : "deterministic",
      checks: { command: "sh check.sh", timeoutMs: 20_000 },
      verifiedCapabilities: { requireVerifiedModels: false },
      container: { image: "sandbox:test", egress: { profile: "unrestricted" } },
      ...(options.split === true
        ? {
            roles: {
              implement: { preset: "claude-opus" },
              fix: { preset: "claude-opus" },
              review: { preset: "codex-astra" },
              ...(options.prWriter === true ? { "pr-writer": { preset: "codex-luna" } } : {}),
            },
          }
        : {}),
      ...options.config,
      stack: { mode: "github-native", autoDrain: true, ...options.stack },
    }),
  );

  const linear = createFakeLinearServer(tickets, {
    apiKey: LINEAR_KEY,
    teams: [{ id: "team-uuid-eng", key: "ENG" }],
    ...options.linear,
  });
  const github = createFakeGitHub([], {
    pageSize: 50,
    checkRunAppSlug: REVIEW_APP,
    ciChecks: options.ciChecks ?? [{ name: "ci/check", conclusion: "success" }],
    branchTip: (branch) => {
      const path = join(project.remoteDir, "refs", "heads", branch);
      return existsSync(path) ? readFileSync(path, "utf8").trim() : null;
    },
  });
  const declared = options.declaredInputs ?? ["issue", "mode", "drain-count"];
  const tokens = new Map<string, Readonly<Record<string, string>>>();
  const sent: Readonly<Record<string, string>>[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.host === "api.linear.app") return linear.fetchFn(input, init);
    const path = url.pathname.replace(`/repos/${TEST_REPO}`, "");
    const json = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status });
    if (path === "/actions/workflows/sandcastle.yml/dispatches") {
      if (options.dispatchStatus !== undefined) return json(options.dispatchStatus, { message: "Resource not accessible by integration" });
      const { ref, inputs } = JSON.parse(init?.body as string) as { ref: string; inputs: Record<string, string> };
      const scopes = tokens.get(/(\S+)$/.exec(new Headers(init?.headers).get("authorization") ?? "")?.[1] ?? "");
      if (scopes?.["permission-actions"] !== "write" || ref !== "main") return json(403, { message: "Forbidden" });
      const unknown = Object.keys(inputs).filter((name) => !declared.includes(name));
      if (unknown.length > 0) return json(422, { message: `Unexpected inputs provided: ${JSON.stringify(unknown)}` });
      sent.push(inputs);
      return json(204, null);
    }
    return github.fetchFn(input, init);
  };

  const jobsWithLinearKey = new Set<string>();
  let runs = 0;
  const runOnce = async (inputs: Readonly<Record<string, string>> | null, startedBy: string): Promise<WorkflowRun> => {
    const index = runs++;
    const root = mkdtempSync(join(project.root, `run-${String(index)}-`));
    const runId = String(2000 + index);
    const mode = inputs?.mode ?? "live";
    const common = {
      HOME: root,
      PATH: process.env.PATH ?? "",
      ...ISOLATED_GIT_ENV,
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: inputs === null ? "schedule" : "workflow_dispatch",
      GITHUB_REPOSITORY: TEST_REPO,
      GITHUB_ACTOR: startedBy,
      GITHUB_REF: "refs/heads/main",
      GITHUB_REF_PROTECTED: "true",
      GITHUB_RUN_ID: runId,
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_WORKFLOW_REF: `${TEST_REPO}/.github/workflows/sandcastle.yml@refs/heads/main`,
    };
    const workspace = join(root, "consumer");
    await git(["clone", "--quiet", project.remoteDir, workspace], { cwd: root, env: ISOLATED_GIT_ENV });

    const logs: Record<string, string> = {};
    const run = await runWorkflow({
      jobs: workflow.jobs,
      inputs: {
        ...Object.fromEntries(Object.entries(workflow.on.workflow_call.inputs).map(([name, input]) => [name, input.default])),
        issue: inputs?.issue ?? "",
        mode,
        "stack-drain": options.stackDrain !== false,
        "review-app": REVIEW_APP,
      },
      github: { token: "dummy-default-token", event: inputs === null ? {} : { inputs } },
      secrets: {
        LINEAR_API_KEY: LINEAR_KEY,
        SANDCASTLE_CLAUDE_API_KEY: "dummy-live-claude-key",
        SANDCASTLE_CODEX_API_KEY: "dummy-live-codex-key",
      },
      scratch: root,
      ...(index === 0 && options.interrupt !== undefined ? { interrupt: options.interrupt } : {}),
      onToken: (jobId, settings) => {
        if (jobId === "stack-continue" && options.dispatchToken === false) return "";
        const token = `dummy-${jobId}-app-token`;
        tokens.set(token, settings);
        return token;
      },
      onAction: async ({ jobId, env }) => {
        if ("LINEAR_API_KEY" in env) jobsWithLinearKey.add(jobId);
        if (
          jobId === "stack-record" &&
          mode === "live" &&
          ![...linear.issuesById.values()].some((issue) => issue.labels.some((label) => label.name === "factory:implementing"))
        ) {
          throw new Error("the Linear ticket was released before its budget was saved");
        }
        const dir = mkdtempSync(join(root, `${jobId}-action-`));
        const outFile = join(dir, "out.txt");
        const summaryFile = join(dir, "summary.md");
        writeFileSync(outFile, "");
        writeFileSync(summaryFile, "");
        const empty = join(dir, "workspace");
        mkdirSync(empty);
        const done = await runActionStage({
          cwd: jobId === "plan-claim" ? workspace : empty,
          fetchFn,
          gitRemoteUrl: project.remoteDir,
          env: {
            ...common,
            ...(jobId.startsWith("engineer-") ? { PATH: runtime.path } : {}),
            GITHUB_OUTPUT: outFile,
            GITHUB_STEP_SUMMARY: summaryFile,
            ...env,
          },
        });
        logs[jobId] = `${logs[jobId] ?? ""}${done.stdout}${done.stderr}${readFileSync(summaryFile, "utf8")}`;
        return { ok: done.exitCode === 0, outputs: readOutputs(outFile) };
      },
    });
    const planned = run.results["plan-claim"]?.outputs ?? {};
    return {
      inputs,
      ticket: planned.should_run === "true" ? (planned.ticket_id ?? null) : null,
      started: run.started,
      artifacts: run.artifacts,
      job: (id) => {
        const job = run.results[id];
        if (job === undefined) throw new Error(`the workflow has no job ${id}`);
        return { ...job, log: `${logs[id] ?? ""}${run.errors.filter((error) => error.startsWith(`${id}:`)).join("\n")}` };
      },
    };
  };

  const calls = (): readonly { readonly mode: string; readonly issue: string; readonly prompt: string }[] => {
    const log = join(runtimeRoot, "calls.jsonl");
    return existsSync(log)
      ? readFileSync(log, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as { mode: string; issue: string; prompt: string })
      : [];
  };
  let taken = 0;

  const mustFindTicket = (ticketId: string) => {
    const found = linear.issuesById.get(ticketId);
    if (found === undefined) throw new Error(`Linear ticket ${ticketId} not found in fake Linear server`);
    return found;
  };

  return {
    project,
    github,
    linear,
    start: async (inputs = { issue: "", mode: "live", "drain-count": "" }) => {
      const done: WorkflowRun[] = [];
      let nextInputs: Readonly<Record<string, string>> | null = inputs;
      let actor = "maintainer";
      do {
        if (done.length >= 25) throw new Error("the Linear drain never stopped");
        done.push(await runOnce(nextInputs, actor));
        nextInputs = sent.shift() ?? null;
        actor = "sandcastle-app[bot]";
      } while (nextInputs !== null);
      return done;
    },
    takeCalls: () => {
      const all = calls();
      const labels = all.slice(taken).map((call) => `${call.mode} ${call.issue}`);
      taken = all.length;
      return labels;
    },
    prompts: (mode) => calls().filter((call) => call.mode === mode).map((call) => call.prompt),
    reviewer: (ticketId, ...decisions) => {
      editScript((script) => {
        script.reviews[ticketId] = [...(script.reviews[ticketId] ?? []), ...decisions];
      });
    },
    crash: (...names) => {
      editScript((script) => {
        script.crash = [...names];
      });
    },
    pullOf: (ticketId) => {
      const opened = github.mutations.filter((request) => request.method === "POST" && request.url.endsWith("/pulls"));
      const index = opened.findIndex((request) => (request.body as { readonly head?: string }).head === `factory/issue-${ticketId}`);
      if (index < 0) throw new Error(`no PR was opened for ticket ${ticketId}`);
      return index + 1;
    },
    labels: (ticketId) => mustFindTicket(ticketId).labels.map((label) => label.name),
    removeLabel: (ticketId, label) => {
      const found = mustFindTicket(ticketId);
      found.labels = found.labels.filter((existing) => existing.name !== label);
    },
    setLabels: (ticketId, names) => {
      const found = mustFindTicket(ticketId);
      found.labels = names.map((name) => {
        const existing = linear.labelsByName.get(name);
        if (existing !== undefined) return existing;
        const created = { id: `manual-label-${name}`, name };
        linear.labelsByName.set(name, created);
        return created;
      });
    },
    attachments: (ticketId) => mustFindTicket(ticketId).attachments,
    comments: (ticketId) => mustFindTicket(ticketId).comments.map((comment) => comment.body),
    jobsWithLinearKey,
    cleanup: project.cleanup,
  };
};

export type CreateLinearCiDrain = (...args: Parameters<typeof createLinearCiDrain>) => Promise<LinearCiDrain>;

/** A Linear CI drain test pairing fake Linear GraphQL, fake GitHub, and a real bare git repository. */
export const linearCiDrainTest = test.extend<{ readonly create: CreateLinearCiDrain }>({
  // eslint-disable-next-line no-empty-pattern -- Vitest reads a fixture's dependencies from this pattern.
  create: async ({}, use) => {
    const made: LinearCiDrain[] = [];
    await use(async (...args) => {
      const ci = await createLinearCiDrain(...args);
      made.push(ci);
      return ci;
    });
    for (const ci of made) ci.cleanup();
  },
});
