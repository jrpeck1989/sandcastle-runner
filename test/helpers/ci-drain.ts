/**
 * Plays whole runs of `.github/workflows/delivery.yml` against a real temporary
 * git remote and a stateful GitHub double. Each job runs the real stage code
 * with only the files and variables the workflow gives it, in the workflow's
 * order. A `workflow_dispatch` that a run sends starts the next run.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { runActionStage } from "../../src/action/stages.ts";
import { git } from "../../src/adapters/git.ts";
import { createTempProject, ISOLATED_GIT_ENV, type TempProject } from "../../src/adapters/temp-project.ts";
import { createFakeContainerRuntime } from "./fake-container-runtime.ts";
import { createFakeGitHub, TEST_REPO, type FakeGitHub, type FixtureCheck, type FixtureIssue } from "./fake-github.ts";

const REVIEW_APP = "sandcastle-review-app";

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
const issue = /factory\/issue-(\d+)/.exec(prompt)[1];
appendFileSync(join(root, "calls.jsonl"), JSON.stringify({ mode, issue: Number(issue), prompt }) + "\n");
const scriptFile = join(root, "script.json");
const script = JSON.parse(readFileSync(scriptFile, "utf8"));
if (script.crash.includes(mode + " " + issue)) process.exit(1);
const file = "part-" + issue + ".txt";
if (mode === "review") {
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
  readonly result: "success" | "failure" | "skipped";
  readonly outputs: Readonly<Record<string, string>>;
  /** Standard output and the run summary. */
  readonly log: string;
}

export interface WorkflowRun {
  readonly inputs: Readonly<Record<string, string>> | null;
  readonly ticket: string | null;
  /** The Engineer jobs that ran, by job ID. */
  readonly engineers: Readonly<Record<string, JobRecord>>;
  readonly jobs: Readonly<Record<"plan-claim" | "publish" | "report" | "stack-record" | "settle" | "stack-drain" | "stack-continue", JobRecord>>;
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
  /** The delivery workflow's `stack-drain` input. On by default. */
  readonly stackDrain?: boolean;
  /** Claude writes the code and Codex reviews it, in separate jobs. */
  readonly split?: boolean;
  /** Cancels or breaks a job of a run before it starts, by run index. */
  readonly failJob?: { readonly run: number; readonly job: "publish" | "report" | "stack-record" | "settle" };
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
      prCopyMode: "deterministic",
      checks: { command: "sh check.sh", timeoutMs: 20_000 },
      verifiedCapabilities: { requireVerifiedModels: false },
      container: { image: "sandbox:test", egress: { profile: "unrestricted" } },
      ...(options.split === true
        ? { roles: { implement: { preset: "claude-opus" }, fix: { preset: "claude-opus" }, review: { preset: "codex-astra" } } }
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
      if (new Headers(init?.headers).get("authorization")?.includes("dispatch-token") !== true || ref !== "main") return json(403, { message: "Forbidden" });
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
    const common = {
      HOME: root,
      PATH: process.env.PATH ?? "",
      ...ISOLATED_GIT_ENV,
      INPUT_MODE: inputs?.mode ?? "live",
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
    const skipped: JobRecord = { result: "skipped", outputs: {}, log: "" };
    const job = async (stage: string, env: Readonly<Record<string, string>>, cwd?: string): Promise<JobRecord> => {
      const dir = mkdtempSync(join(root, `${stage}-`));
      const outFile = join(dir, "out.txt");
      const summaryFile = join(dir, "summary.md");
      writeFileSync(outFile, "");
      writeFileSync(summaryFile, "");
      const empty = join(dir, "workspace");
      mkdirSync(empty);
      const done = await runActionStage({
        cwd: cwd ?? empty,
        fetchFn,
        gitRemoteUrl: project.remoteDir,
        env: { ...common, INPUT_STAGE: stage, GITHUB_OUTPUT: outFile, GITHUB_STEP_SUMMARY: summaryFile, ...env },
      });
      return {
        result: done.exitCode === 0 ? "success" : "failure",
        outputs: readOutputs(outFile),
        log: `${done.stdout}${done.stderr}${readFileSync(summaryFile, "utf8")}`,
      };
    };
    const artifact = (name: string, from?: string): string => {
      const dir = join(root, name);
      if (from === undefined) mkdirSync(dir);
      else cpSync(from, dir, { recursive: true });
      return dir;
    };
    const broken = (name: string): boolean => options.failJob?.run === index && options.failJob.job === name;
    const failure: JobRecord = { result: "failure", outputs: {}, log: "broken by the test" };

    const workspace = join(root, "consumer");
    await git(["clone", "--quiet", project.remoteDir, workspace], { cwd: root, env: ISOLATED_GIT_ENV });
    const planDir = artifact("delivery-plan");
    const drainCount = inputs?.["drain-count"] ?? "";
    const review = { "INPUT_REVIEW-APP": REVIEW_APP, "INPUT_CHECK-NAME": "" };
    const plan = await job(
      "plan-claim",
      {
        INPUT_TICKET: inputs?.issue ?? "",
        "INPUT_DEFAULT-BRANCH": "main",
        "INPUT_STACK-DRAIN": options.stackDrain === false ? "false" : "true",
        "INPUT_DRAIN-COUNT": drainCount,
        "INPUT_ARTIFACT-DIR": planDir,
        GITHUB_TOKEN: "dummy-plan-token",
        ...review,
      },
      workspace,
    );
    const shouldRun = plan.result === "success" && plan.outputs.should_run === "true";
    const planPath = { "INPUT_PLAN-PATH": join(planDir, "delivery-plan.json") };

    const engineers: Record<string, JobRecord> = {};
    let publish = skipped;
    let report = skipped;
    let record = skipped;
    let settle = skipped;
    if (shouldRun) {
      const output = artifact("engineer-output", planDir);
      const engineer = async (id: string, scope: string, provider: "claude" | "codex"): Promise<JobRecord> =>
        (engineers[id] = await job("engineer", {
          PATH: runtime.path,
          "INPUT_ROLE-SCOPE": scope,
          INPUT_PROVIDER: provider === "claude" ? "claude-code" : "codex",
          "INPUT_PLAN-PATH": join(output, "delivery-plan.json"),
          "INPUT_ARTIFACT-DIR": output,
          SANDCASTLE_PROVIDER_MODE: "live",
          ...(provider === "claude" ? { SANDCASTLE_CLAUDE_API_KEY: "dummy-live-claude-key" } : { SANDCASTLE_CODEX_API_KEY: "dummy-live-codex-key" }),
        }));
      let decided: JobRecord;
      if (plan.outputs.provider_mode === "single-provider") {
        decided = await engineer("engineer-claude", "all", "claude");
      } else {
        decided = await engineer("engineer-implement-claude", "implement", "claude");
        if (decided.result === "success") decided = await engineer("engineer-review-codex", "review", "codex");
        if (decided.result === "success" && decided.outputs.needs_fix === "true") {
          decided = await engineer("engineer-fix-claude", "fix", "claude");
          if (decided.result === "success") decided = await engineer("engineer-rereview-codex", "review", "codex");
        }
      }
      if (decided.result === "success" && decided.outputs.approved === "true") {
        publish = broken("publish")
          ? failure
          : await job("publish", { ...planPath, "INPUT_ARTIFACT-DIR": output, GITHUB_PUBLISH_TOKEN: "dummy-publish-token" });
        if (publish.result === "success" && plan.outputs.stack_mode === "github-native") {
          const synced = await job("stack", { "INPUT_ARTIFACT-DIR": output, GITHUB_PUBLISH_TOKEN: "dummy-publish-token" });
          publish = { ...publish, result: synced.result, log: `${publish.log}${synced.log}` };
        }
      }
      if (publish.result === "success" && publish.outputs.published === "true") {
        report = broken("report")
          ? failure
          : await job("report", { "INPUT_ARTIFACT-DIR": output, INPUT_PR: publish.outputs.pr_number ?? "", GITHUB_REPORT_TOKEN: "dummy-report-token" });
      }
      const needs = (jobs: Readonly<Record<string, JobRecord>>) => Object.fromEntries(
        Object.entries({ "plan-claim": plan, ...engineers, publish, report, ...jobs }).map(([id, { result, outputs }]) => [id, { result, outputs }]),
      );
      if (plan.outputs.auto_drain === "true") {
        const stillOwned = common.INPUT_MODE !== "live" || github.labels(Number(plan.outputs.ticket_id)).includes("factory:implementing");
        if (!stillOwned) throw new Error("the ticket was released before its budget was saved");
        record = broken("stack-record")
          ? failure
          : await job("record-delivery", {
              "INPUT_ARTIFACT-DIR": planDir,
              "INPUT_JOB-RESULTS": JSON.stringify(needs({})),
              GITHUB_PUBLISH_TOKEN: "dummy-record-token",
            });
      }
      settle = broken("settle")
        ? failure
        : await job("settle", {
            INPUT_TICKET: plan.outputs.ticket_id ?? "",
            "INPUT_TRACKER-CONFIG": plan.outputs.tracker_config ?? "",
            "INPUT_JOB-RESULTS": JSON.stringify(needs({ "stack-record": record })),
            GITHUB_TOKEN: "dummy-settle-token",
          });
    }

    let drain = skipped;
    let next = skipped;
    if (plan.result === "success" && plan.outputs.auto_drain === "true") {
      drain = await job("drain", {
        "INPUT_ARTIFACT-DIR": planDir,
        ...review,
        INPUT_TICKET: inputs?.issue ?? "",
        "INPUT_DRAIN-COUNT": drainCount,
        "INPUT_SETTLE-RESULT": settle.result,
        "INPUT_SETTLE-STAGE": settle.outputs.stage ?? "",
        "INPUT_SETTLE-REASON": settle.outputs.reason ?? "",
        GITHUB_PUBLISH_TOKEN: "dummy-publish-token",
      });
      if (common.INPUT_MODE === "live" && drain.result === "success" && drain.outputs.continue === "true") {
        next = await job("continue-drain", {
          "INPUT_DEFAULT-BRANCH": "main",
          "INPUT_DRAIN-COUNT": drain.outputs.drain_count ?? "",
          "INPUT_EVENT-INPUTS": JSON.stringify(inputs),
          GITHUB_DISPATCH_TOKEN: options.dispatchToken === false ? "" : "dummy-dispatch-token",
        });
      }
    }
    return {
      inputs,
      ticket: shouldRun ? (plan.outputs.ticket_id ?? null) : null,
      engineers,
      jobs: { "plan-claim": plan, publish, report, "stack-record": record, settle, "stack-drain": drain, "stack-continue": next },
    };
  };

  const calls = (): readonly { readonly mode: string; readonly issue: number; readonly prompt: string }[] => {
    const log = join(runtimeRoot, "calls.jsonl");
    return existsSync(log)
      ? readFileSync(log, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as { mode: string; issue: number; prompt: string })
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
      const labels = all.slice(taken).map((call) => `${call.mode} ${String(call.issue)}`);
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
