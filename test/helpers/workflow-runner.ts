/**
 * Runs a parsed GitHub Actions workflow in-process, so a test can check which
 * jobs start, which artifacts they hand on, and which secrets each one holds.
 *
 * It follows the documented GitHub rules this repository depends on:
 * - a job condition without a status function gets an implicit `success()`, which
 *   is false when any ancestor job failed, was cancelled, or was skipped;
 * - downloading an artifact that does not exist fails the job;
 * - an artifact name can be uploaded only once per run.
 *
 * `run` steps that call the bundled action go to `onAction`. Every other `run`
 * step executes in a real shell. Anything the interpreter does not know throws.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type JobResult = "success" | "failure" | "cancelled" | "skipped";

export interface WorkflowStep {
  readonly id?: string;
  readonly name?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly env?: Readonly<Record<string, unknown>>;
  readonly with?: Readonly<Record<string, unknown>>;
}

export interface WorkflowJob {
  readonly needs?: string | readonly string[];
  readonly if?: string;
  readonly env?: Readonly<Record<string, unknown>>;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly steps?: readonly WorkflowStep[];
}

export interface ActionCall {
  readonly jobId: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface ActionReply {
  readonly ok: boolean;
  readonly outputs: Readonly<Record<string, string>>;
}

export interface WorkflowRunOptions {
  readonly jobs: Readonly<Record<string, WorkflowJob>>;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly scratch: string;
  readonly onAction: (call: ActionCall) => Promise<ActionReply>;
  /**
   * Ends a job with this result although its condition held. A failed or cancelled
   * job stops after its last step, so it keeps its outputs and artifacts, which is
   * the hardest case for the jobs after it.
   */
  readonly interrupt?: Readonly<Record<string, Exclude<JobResult, "success">>>;
  /** The `github` context. */
  readonly github?: Readonly<Record<string, unknown>>;
  /** Gives the token a GitHub App token step returns for the permissions it asks for. */
  readonly onToken?: (jobId: string, settings: Readonly<Record<string, string>>) => string;
}

export interface WorkflowRun {
  readonly results: Readonly<Record<string, { readonly result: JobResult; readonly outputs: Readonly<Record<string, string>> }>>;
  /** Jobs that started, in order. */
  readonly started: readonly string[];
  readonly artifacts: readonly string[];
  /** Why a job failed inside the interpreter, for example a missing artifact. */
  readonly errors: readonly string[];
}

type Context = Readonly<Record<string, unknown>>;
type Functions = Readonly<Record<string, (...args: readonly unknown[]) => unknown>>;

const TOKEN = /\s*(?:'((?:[^']|'')*)'|(&&|\|\||==|!=|[!().,*[\]])|([A-Za-z_][A-Za-z0-9_-]*)|(\d+))/y;

interface Token {
  readonly kind: "string" | "operator" | "name" | "number";
  readonly text: string;
}

const tokenise = (source: string): Token[] => {
  const tokens: Token[] = [];
  const text = source.trim();
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex;
    const match = TOKEN.exec(text);
    if (match === null) throw new Error(`Cannot read the expression at "${text.slice(at, at + 40)}"`);
    if (match[1] !== undefined) tokens.push({ kind: "string", text: match[1].replaceAll("''", "'") });
    else if (match[2] !== undefined) tokens.push({ kind: "operator", text: match[2] });
    else if (match[3] !== undefined) tokens.push({ kind: "name", text: match[3] });
    else tokens.push({ kind: "number", text: match[4] ?? "" });
  }
  return tokens;
};

const truthy = (value: unknown): boolean => value !== undefined && value !== null && value !== "" && value !== false && value !== 0;

const FILTERED = Symbol("filtered");
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isFiltered = (value: unknown): value is unknown[] => Array.isArray(value) && FILTERED in value;
const filtered = (values: readonly unknown[]): unknown[] => Object.assign([...values], { [FILTERED]: true });

const property = (value: unknown, name: string): unknown => {
  if (isFiltered(value)) {
    return filtered(value.filter((item) => isObject(item) && name in item).map((item) => (item as Record<string, unknown>)[name]));
  }
  return isObject(value) ? value[name] : undefined;
};

/** GitHub compares strings without case. Comparing two types would need its number coercion, so that throws. */
const looselyEqual = (left: unknown, right: unknown): boolean => {
  const a = left ?? "";
  const b = right ?? "";
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() === b.toLowerCase();
  if (typeof a !== typeof b) throw new Error(`Unsupported comparison of ${typeof a} with ${typeof b}`);
  return a === b;
};

/** Evaluates one GitHub Actions expression, without the surrounding `${{ }}`. */
const evaluateExpression = (source: string, context: Context, functions: Functions = {}): unknown => {
  const tokens = tokenise(source);
  let at = 0;
  const isOperator = (text: string): boolean => tokens[at]?.kind === "operator" && tokens[at]?.text === text;
  const take = (text: string): boolean => {
    if (!isOperator(text)) return false;
    at += 1;
    return true;
  };
  const expect = (text: string): void => {
    if (!take(text)) throw new Error(`Expected "${text}" but found "${tokens[at]?.text ?? "the end"}" in: ${source}`);
  };

  const primary = (): unknown => {
    if (take("!")) return !truthy(primary());
    if (take("(")) {
      const value = or();
      expect(")");
      return value;
    }
    const token = tokens[at];
    at += 1;
    if (token === undefined || token.kind === "operator") throw new Error(`Unexpected "${token?.text ?? "end"}" in: ${source}`);
    if (token.kind === "string") return token.text;
    if (token.kind === "number") return Number(token.text);
    if (token.text === "true" || token.text === "false") return token.text === "true";
    if (take("(")) {
      const args: unknown[] = [];
      if (!isOperator(")")) {
        do args.push(or());
        while (take(","));
      }
      expect(")");
      const call = functions[token.text];
      if (call === undefined) throw new Error(`Unknown function "${token.text}" in: ${source}`);
      return call(...args);
    }
    if (!(token.text in context)) throw new Error(`Context "${token.text}" is not available in: ${source}`);
    let value = context[token.text];
    for (;;) {
      if (take("[")) {
        value = property(value, asText(or()));
        expect("]");
        continue;
      }
      if (!take(".")) break;
      if (take("*")) value = filtered(isObject(value) ? Object.values(value) : []);
      else {
        const name = tokens[at];
        at += 1;
        if (name?.kind !== "name") throw new Error(`Expected a property name in: ${source}`);
        value = property(value, name.text);
      }
    }
    return value;
  };
  const equality = (): unknown => {
    let left = primary();
    for (;;) {
      if (take("==")) left = looselyEqual(left, primary());
      else if (take("!=")) left = !looselyEqual(left, primary());
      else return left;
    }
  };
  // Both sides are always parsed; `&&` and `||` return an operand, as GitHub's do.
  const and = (): unknown => {
    let left = equality();
    while (take("&&")) {
      const right = equality();
      left = truthy(left) ? right : left;
    }
    return left;
  };
  function or(): unknown {
    let left = and();
    while (take("||")) {
      const right = and();
      left = truthy(left) ? left : right;
    }
    return left;
  }

  const value = or();
  if (at !== tokens.length) throw new Error(`Unexpected "${tokens[at]?.text ?? ""}" in: ${source}`);
  return value;
};

const asText = (value: unknown): string => {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  throw new Error("An expression result that is not text was used as text");
};

const contains = (haystack: unknown, needle: unknown): boolean =>
  Array.isArray(haystack)
    ? haystack.some((item) => looselyEqual(item, needle))
    : asText(haystack).toLowerCase().includes(asText(needle).toLowerCase());

const BASE_FUNCTIONS: Functions = { contains, toJSON: (value) => JSON.stringify(value, null, 2) };

const interpolate = (template: unknown, context: Context): string =>
  asText(template).replace(/\$\{\{(.*?)\}\}/gs, (_all, expression: string) =>
    asText(evaluateExpression(expression, context, BASE_FUNCTIONS)),
  );

const interpolateAll = (values: Readonly<Record<string, unknown>> | undefined, context: Context): Record<string, string> =>
  Object.fromEntries(Object.entries(values ?? {}).map(([name, value]) => [name, interpolate(value, context)]));

const needsOf = (job: WorkflowJob | undefined): readonly string[] => [job?.needs ?? []].flat();

const ACTION_COMMAND = /^node "\$(?:RUNNER_TEMP\/sandcastle-runner|GITHUB_WORKSPACE\/_runner\/bundle)\/action\/index\.js"$/;

export const runWorkflow = async (options: WorkflowRunOptions): Promise<WorkflowRun> => {
  const { jobs, inputs, scratch, onAction, interrupt = {} } = options;
  const secrets = options.secrets ?? {};
  const store = join(scratch, "artifact-store");
  mkdirSync(store, { recursive: true });
  const finished: Record<string, { readonly result: JobResult; readonly outputs: Record<string, string> }> = {};
  const started: string[] = [];
  const errors: string[] = [];

  const ancestorsOf = (jobId: string): ReadonlySet<string> => {
    const seen = new Set<string>();
    const visit = (id: string): void => {
      for (const parent of needsOf(jobs[id])) {
        if (seen.has(parent)) continue;
        seen.add(parent);
        visit(parent);
      }
    };
    visit(jobId);
    return seen;
  };

  const shouldStart = (jobId: string, needs: Context): boolean => {
    const condition = jobs[jobId]?.if;
    const success = (): boolean => [...ancestorsOf(jobId)].every((id) => finished[id]?.result === "success");
    if (condition === undefined) return success();
    const value = truthy(evaluateExpression(condition, { needs, inputs }, { ...BASE_FUNCTIONS, always: () => true, cancelled: () => false, success }));
    return /\b(?:always|success|failure|cancelled)\(\)/.test(condition) ? value : value && success();
  };

  const runSteps = async (jobId: string, job: WorkflowJob, needs: Context): Promise<{ readonly ok: boolean; readonly outputs: Record<string, string> }> => {
    const temp = mkdtempSync(join(scratch, `${jobId}-`));
    const steps: Record<string, { readonly outputs: Readonly<Record<string, string>> }> = {};
    const base = { needs, inputs, secrets, steps, runner: { temp }, github: { ...(options.github ?? { token: "" }), job: jobId }, job: {} };
    const jobEnv = interpolateAll(job.env, base);
    let failed = false;
    for (const step of job.steps ?? []) {
      const context = { ...base, env: jobEnv };
      const stepFunctions: Functions = {
        ...BASE_FUNCTIONS,
        always: () => true,
        cancelled: () => false,
        success: () => !failed,
        failure: () => failed,
      };
      if (step.if === undefined) {
        if (failed) continue;
      } else {
        const hasStatusFn = /\b(?:always|success|failure|cancelled)\(\)/.test(step.if);
        const cond = truthy(evaluateExpression(step.if, context, stepFunctions));
        if (!(hasStatusFn ? cond : !failed && cond)) continue;
      }
      const settings = interpolateAll(step.with, context);
      const env = { ...jobEnv, ...interpolateAll(step.env, context) };
      let outputs: Readonly<Record<string, string>> = {};
      if (step.run !== undefined && ACTION_COMMAND.test(step.run.trim())) {
        const reply = await onAction({ jobId, env });
        outputs = reply.outputs;
        if (!reply.ok) {
          // GitHub still evaluates the job's outputs and runs `if: always()` cleanup/upload steps.
          errors.push(`${jobId}: the action failed in step "${step.name ?? ""}"`);
          if (step.id !== undefined) steps[step.id] = { outputs };
          failed = true;
          continue;
        }
      } else if (step.run !== undefined) {
        const outputFile = join(temp, "github-output");
        writeFileSync(outputFile, "");
        execFileSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], { cwd: temp, env: { PATH: process.env.PATH, ...env, GITHUB_OUTPUT: outputFile } });
        outputs = Object.fromEntries(
          readFileSync(outputFile, "utf8")
            .split("\n")
            .filter((line) => line.includes("="))
            .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
        );
        rmSync(outputFile);
      } else if (step.uses?.startsWith("actions/download-artifact@") === true) {
        const from = join(store, settings.name ?? "");
        if (settings.name === undefined || !existsSync(from)) throw new Error(`no artifact named "${settings.name ?? ""}"`);
        cpSync(from, settings.path ?? "", { recursive: true });
      } else if (step.uses?.startsWith("actions/upload-artifact@") === true) {
        if (settings["if-no-files-found"] === "ignore" && !existsSync(settings.path ?? "")) continue;
        const to = join(store, settings.name ?? "");
        if (settings.name === undefined || existsSync(to)) throw new Error(`artifact "${settings.name ?? ""}" already exists`);
        mkdirSync(to);
        if (existsSync(settings.path ?? "")) cpSync(settings.path ?? "", to, { recursive: true });
      } else if (options.onToken !== undefined && step.uses?.startsWith("actions/create-github-app-token@") === true) {
        outputs = { token: options.onToken(jobId, settings) };
      } else if (!/^actions\/(?:checkout|setup-node|create-github-app-token)@/.test(step.uses ?? "")) {
        throw new Error(`unknown step "${step.name ?? step.uses ?? ""}"`);
      }
      if (step.id !== undefined) steps[step.id] = { outputs };
    }
    return { ok: !failed, outputs: interpolateAll(job.outputs, base) };
  };

  const waiting = new Set(Object.keys(jobs));
  while (waiting.size > 0) {
    const jobId = [...waiting].find((id) => needsOf(jobs[id]).every((parent) => parent in finished));
    const job = jobId === undefined ? undefined : jobs[jobId];
    if (jobId === undefined || job === undefined) throw new Error(`Jobs need each other or a missing job: ${[...waiting].join(", ")}`);
    waiting.delete(jobId);
    const needs = Object.fromEntries(needsOf(job).map((id) => [id, finished[id]]));
    const stop = interrupt[jobId];
    if (!shouldStart(jobId, needs) || stop === "skipped") {
      finished[jobId] = { result: "skipped", outputs: {} };
      continue;
    }
    started.push(jobId);
    try {
      const { ok, outputs } = await runSteps(jobId, job, needs);
      finished[jobId] = { result: stop ?? (ok ? "success" : "failure"), outputs };
    } catch (error) {
      errors.push(`${jobId}: ${error instanceof Error ? error.message : String(error)}`);
      finished[jobId] = { result: "failure", outputs: {} };
    }
  }
  return {
    results: finished,
    started,
    artifacts: readdirSync(store).sort(),
    errors,
  };
};
