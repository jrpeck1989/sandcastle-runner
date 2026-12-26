/**
 * Pure static safety auditor for GitHub Actions workflows (`.github/workflows/*.yml|*.yaml`).
 *
 * Because `sandcastle-runner` pushes unreviewed candidate branches and opens
 * same-repository pull requests (not fork PRs), repository secrets and OIDC
 * roles are exposed to any workflow that runs on arbitrary branch pushes,
 * same-repo `pull_request` events, or `pull_request_target` events.
 */
import { parse as parseYaml } from "yaml";
import { PLACEHOLDER_RELEASE_SHA } from "./init-scaffold.ts";
import { isRecord } from "./primitives.ts";

export interface WorkflowFileInput {
  readonly path: string;
  readonly content: string;
}

export interface WorkflowAuditOptions {
  readonly defaultBranch?: string;
  /** Prefix of the branches the runner opens pull requests from. Defaults to `factory/`. */
  readonly branchPrefix?: string;
}

/** Covers every branch the runner creates by default (`factory/issue-*` and `factory/recovery/*`). */
export const DEFAULT_AUDIT_BRANCH_PREFIX = "factory/";

export type WorkflowFindingStatus = "pass" | "warn" | "fail";

export type WorkflowFindingCode =
  | "DOCTOR_WORKFLOWS_OK"
  | "DOCTOR_WORKFLOWS_NONE"
  | "DOCTOR_WORKFLOW_PARSE_ERROR"
  | "DOCTOR_WORKFLOW_SECRETS_INHERIT"
  | "DOCTOR_WORKFLOW_UNSAFE_PR_TARGET"
  | "DOCTOR_WORKFLOW_PR_TARGET_REVIEW"
  | "DOCTOR_WORKFLOW_UNSAFE_PUSH"
  | "DOCTOR_WORKFLOW_BROAD_PUSH"
  | "DOCTOR_WORKFLOW_UNSAFE_PR_SECRETS"
  | "DOCTOR_WORKFLOW_GUARDED_PR_SECRETS"
  | "DOCTOR_WORKFLOW_UNPINNED_REF"
  | "DOCTOR_WORKFLOW_PLACEHOLDER_SHA";

export interface WorkflowAuditFinding {
  readonly id: string;
  readonly category: "workflows";
  readonly status: WorkflowFindingStatus;
  readonly code: WorkflowFindingCode;
  readonly message: string;
  readonly remediation?: string;
  readonly location?: string;
}

const PRIVILEGED_PERMISSION_SCOPES = new Set([
  "id-token",
  "deployments",
  "packages",
  "contents",
  "actions",
  "security-events",
]);

const CLOUD_OR_DEPLOY_ACTIONS: readonly RegExp[] = [
  /^aws-actions\/configure-aws-credentials(?:@|$)/i,
  /^google-github-actions\/auth(?:@|$)/i,
  /^azure\/login(?:@|$)/i,
  /^cloudflare\/wrangler-action(?:@|$)/i,
  /^amondnet\/vercel-action(?:@|$)/i,
  /^superfly\/flyctl-actions(?:@|$)/i,
  /^docker\/login-action(?:@|$)/i,
];

const DEPLOY_RUN_PATTERNS: readonly RegExp[] = [
  /\bterraform\s+apply\b/i,
  /\bpulumi\s+up\b/i,
  /\bnpm\s+publish\b/i,
  /\bhelm\s+(?:upgrade|install)\b/i,
  /\bserverless\s+deploy\b/i,
  /\bflyctl\s+deploy\b/i,
  /\bwrangler\s+(?:deploy|publish)\b/i,
  /\bkubectl\s+apply\b/i,
  /\baws\s+(?:s3\s+sync|cloudformation\s+deploy|ecs\s+update-service|lambda\s+update-function-code)\b/i,
];

const FULL_SHA_REF_PATTERN = /@[0-9a-f]{40}$/;

interface NormalizedTriggers {
  readonly hasPush: boolean;
  readonly pushConfig: unknown;
  readonly hasPullRequest: boolean;
  readonly pullRequestConfig: unknown;
  readonly hasPullRequestTarget: boolean;
}

const normalizeTriggers = (rawOn: unknown): NormalizedTriggers => {
  if (typeof rawOn === "string") {
    return {
      hasPush: rawOn === "push",
      pushConfig: null,
      hasPullRequest: rawOn === "pull_request",
      pullRequestConfig: null,
      hasPullRequestTarget: rawOn === "pull_request_target",
    };
  }
  if (Array.isArray(rawOn)) {
    const names = rawOn.filter((entry): entry is string => typeof entry === "string");
    return {
      hasPush: names.includes("push"),
      pushConfig: null,
      hasPullRequest: names.includes("pull_request"),
      pullRequestConfig: null,
      hasPullRequestTarget: names.includes("pull_request_target"),
    };
  }
  if (isRecord(rawOn)) {
    return {
      hasPush: "push" in rawOn,
      pushConfig: rawOn.push,
      hasPullRequest: "pull_request" in rawOn,
      pullRequestConfig: rawOn.pull_request,
      hasPullRequestTarget: "pull_request_target" in rawOn,
    };
  }
  return { hasPush: false, pushConfig: null, hasPullRequest: false, pullRequestConfig: null, hasPullRequestTarget: false };
};

const toStringList = (value: unknown): string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return [];
};

/**
 * Returns true if an `on.push` trigger configuration can fire on unreviewed
 * non-default branches (such as `factory/issue-*`).
 */
const pushMatchesUnreviewedBranches = (pushConfig: unknown, defaultBranch: string): boolean => {
  if (pushConfig === null || pushConfig === undefined || !isRecord(pushConfig)) {
    return true;
  }

  const branches = toStringList(pushConfig.branches);
  const branchesIgnore = toStringList(pushConfig["branches-ignore"]);
  const tags = toStringList(pushConfig.tags);
  const tagsIgnore = toStringList(pushConfig["tags-ignore"]);

  // Tag-only push trigger never fires on branch pushes.
  if (branches.length === 0 && branchesIgnore.length === 0 && (tags.length > 0 || tagsIgnore.length > 0)) {
    return false;
  }

  if (branches.length > 0) {
    const positivePatterns = branches.filter((pattern) => !pattern.startsWith("!"));
    if (positivePatterns.length === 0) return true;
    const allowedDefaults = new Set([defaultBranch, `refs/heads/${defaultBranch}`]);
    return positivePatterns.some((pattern) => !allowedDefaults.has(pattern.trim()));
  }

  // `branches-ignore` alone or empty push mapping still fires on arbitrary non-ignored branches.
  return true;
};

/** Splits an expression by a top-level operator outside parentheses and quotes. */
const splitTopLevel = (expr: string, operator: "||" | "&&"): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let start = 0;

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && expr.startsWith(operator, i)) {
      parts.push(expr.slice(start, i).trim());
      start = i + 2;
      i += 1;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts;
};

const stripOuterParens = (expr: string): string => {
  let current = expr.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    let depth = 0;
    let quote: string | null = null;
    let wrapsAll = true;
    for (let i = 0; i < current.length; i += 1) {
      const ch = current[i];
      if (quote !== null) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') quote = ch;
      else if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      if (depth === 0 && i < current.length - 1) {
        wrapsAll = false;
        break;
      }
    }
    if (!wrapsAll || depth !== 0) break;
    current = current.slice(1, -1).trim();
  }
  return current;
};

const clauseExcludesEvent = (clause: string, eventName: string): boolean => {
  const normalized = stripOuterParens(clause).toLowerCase();
  const escapedEvent = eventName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // Explicit inequality check: `github.event_name != 'pull_request'`
  if (new RegExp(`github\\.event_name\\s*!=\\s*['"]${escapedEvent}['"]`).test(normalized)) {
    return true;
  }

  // Positive equality check for a different event (and no positive equality for this event in the same clause)
  const eqMatches = [...normalized.matchAll(/github\.event_name\s*==\s*['"]([a-z0-9_]+)['"]/g)];
  if (eqMatches.length > 0 && eqMatches.every((match) => match[1] !== eventName.toLowerCase())) {
    return true;
  }

  return false;
};

const canJobRunOnEvent = (job: Record<string, unknown>, eventName: "push" | "pull_request" | "pull_request_target"): boolean => {
  if (typeof job.if !== "string" || job.if.trim() === "") return true;
  const unwrapped = job.if.trim().replace(/^\$\{\{/, "").replace(/\}\}$/, "").trim();
  const clauses = splitTopLevel(unwrapped, "||").filter((clause) => clause.length > 0);
  return clauses.some((clause) => !clauseExcludesEvent(clause, eventName));
};

/**
 * Conditions that must all hold for a job to run. A clause containing a top-level `||` is kept whole,
 * so it never looks like a guard.
 */
const requiredConditions = (expr: string): string[] => {
  const inner = stripOuterParens(expr);
  if (splitTopLevel(inner, "||").length > 1) return [inner];
  const clauses = splitTopLevel(inner, "&&");
  return clauses.length === 1 ? [inner] : clauses.flatMap(requiredConditions);
};

const jobRequiredConditions = (job: Record<string, unknown>): string[] => {
  if (typeof job.if !== "string") return [];
  if (!job.if.includes("${{")) return requiredConditions(job.if);
  // GitHub turns any text around `${{ }}`, even a trailing newline, into a string that is always true.
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(job.if)?.[1];
  if (wrapped === undefined || wrapped.includes("${{") || wrapped.includes("}}")) return [];
  return requiredConditions(wrapped);
};

const requiresMergedPullRequest = (job: Record<string, unknown>): boolean =>
  jobRequiredConditions(job).some((condition) =>
    /^github\.event\.pull_request\.merged(?:\s*==\s*true)?$/i.test(condition),
  );

/** True if the job never runs for a pull request from a branch that starts with `branchPrefix`. */
const excludesRunnerBranches = (job: Record<string, unknown>, branchPrefix: string): boolean =>
  jobRequiredConditions(job).some((condition) => {
    if (!condition.startsWith("!")) return false;
    const call = stripOuterParens(condition.slice(1));
    const excluded = /^startsWith\(\s*github\.head_ref\s*,\s*'([^']+)'\s*\)$/i.exec(call)?.[1];
    // GitHub's startsWith ignores case. A shorter excluded prefix covers the runner's branches too.
    return excluded !== undefined && branchPrefix.toLowerCase().startsWith(excluded.toLowerCase());
  });

const collectStrings = (value: unknown, out: string[]): void => {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return;
  }
  if (isRecord(value)) {
    for (const entry of Object.values(value)) collectStrings(entry, out);
  }
};

/** The bodies of every `${{ }}` in a text. A `}}` inside a quoted string does not end an expression. */
const expressionsIn = (text: string): string[] => {
  const bodies: string[] = [];
  let start = text.indexOf("${{");
  while (start !== -1) {
    let end = start + 3;
    let quoted = false;
    // An escaped quote (`''`) closes and reopens the string, so it needs no special case.
    while (end < text.length && (quoted || !text.startsWith("}}", end))) {
      if (text[end] === "'") quoted = !quoted;
      end += 1;
    }
    bodies.push(text.slice(start + 3, end));
    start = text.indexOf("${{", end);
  }
  return bodies;
};

const UNNAMED_SECRETS = "all or computed names";

/** Names of the secrets an expression reads, or `UNNAMED_SECRETS` for `toJSON(secrets)`, `secrets.*` and `secrets[...]`. */
const secretsInExpression = (expression: string): string[] => {
  // Text in a string is not a reference, except for the name in `secrets['NAME']`.
  const code = expression.replace(/'(?:[^']|'')*'/g, (literal, offset: number) =>
    /\bsecrets\s*\[\s*$/i.test(expression.slice(0, offset)) ? literal : "''",
  );
  return [
    ...code.matchAll(/(?<![\w-]|\.\s*)secrets(?![\w-])(?:\s*\.\s*([a-z_][\w-]*)|\s*\[\s*'([^']+)'\s*\])?/gi),
  ].map((match) => match[1] ?? match[2] ?? UNNAMED_SECRETS);
};

/** Secrets other than `GITHUB_TOKEN` that reach a job, including through the `env` and `defaults` of its workflow. */
const extractNonGithubTokenSecrets = (job: Record<string, unknown>, workflow: Record<string, unknown>): string[] => {
  const strings: string[] = [];
  collectStrings([job, workflow.env, workflow.defaults], strings);
  // An `if` is an expression even without `${{ }}`.
  const steps: readonly unknown[] = Array.isArray(job.steps) ? job.steps : [];
  const conditions = [job, ...steps].flatMap((owner) => (isRecord(owner) && typeof owner.if === "string" ? [owner.if] : []));
  const names = [...strings.flatMap(expressionsIn), ...conditions].flatMap(secretsInExpression);
  return [...new Set(names.filter((name) => name.toUpperCase() !== "GITHUB_TOKEN"))].sort();
};

/** Joins lines that end in a backslash, as a shell does. */
const joinContinuedLines = (script: string): string => script.replace(/\\\r?\n/g, "");

const isEnvironmentName = (value: unknown): boolean =>
  value !== undefined && value !== null && !(typeof value === "string" && value.trim() === "");

const describePrivilegedPermissions = (permissions: unknown): string[] => {
  if (permissions === undefined || permissions === null) return [];
  if (typeof permissions === "string") {
    return permissions.trim().toLowerCase() === "write-all" ? ["permissions: write-all"] : [];
  }
  if (!isRecord(permissions)) return [];
  const risky: string[] = [];
  for (const [scope, level] of Object.entries(permissions)) {
    if (
      PRIVILEGED_PERMISSION_SCOPES.has(scope.toLowerCase()) &&
      typeof level === "string" &&
      level.trim().toLowerCase() === "write"
    ) {
      risky.push(`${scope}: write`);
    }
  }
  return risky;
};

interface JobRiskAssessment {
  readonly secrets: readonly string[];
  readonly hasEnvironment: boolean;
  readonly privilegedPermissions: readonly string[];
  readonly deploySignals: readonly string[];
  readonly checksOutPrHead: boolean;
}

const assessJobRisk = (job: Record<string, unknown>, workflow: Record<string, unknown>): JobRiskAssessment => {
  const secrets = extractNonGithubTokenSecrets(job, workflow);
  const hasEnvironment = isEnvironmentName(isRecord(job.environment) ? job.environment.name : job.environment);

  const effectivePermissions = "permissions" in job ? job.permissions : workflow.permissions;
  const privilegedPermissions = describePrivilegedPermissions(effectivePermissions);

  const deploySignals: string[] = [];
  let checksOutPrHead = false;

  if (typeof job.uses === "string") {
    for (const pattern of CLOUD_OR_DEPLOY_ACTIONS) {
      if (pattern.test(job.uses.trim())) deploySignals.push(`uses ${job.uses.trim()}`);
    }
  }

  const steps = Array.isArray(job.steps) ? job.steps : [];
  for (const rawStep of steps) {
    if (!isRecord(rawStep)) continue;
    const uses = typeof rawStep.uses === "string" ? rawStep.uses.trim() : "";
    if (uses !== "") {
      for (const pattern of CLOUD_OR_DEPLOY_ACTIONS) {
        if (pattern.test(uses)) deploySignals.push(`uses ${uses.split("@")[0] ?? uses}`);
      }
      if (/^actions\/checkout(?:@|$)/i.test(uses) && isRecord(rawStep.with)) {
        const ref = typeof rawStep.with.ref === "string" ? rawStep.with.ref : "";
        if (/github\.event\.pull_request\.head|github\.head_ref/i.test(ref)) {
          checksOutPrHead = true;
        }
      }
    }
    const run = typeof rawStep.run === "string" ? joinContinuedLines(rawStep.run) : "";
    if (run !== "") {
      for (const pattern of DEPLOY_RUN_PATTERNS) {
        const match = pattern.exec(run);
        if (match !== null) deploySignals.push(`runs "${match[0]}"`);
      }
    }
  }

  return {
    secrets,
    hasEnvironment,
    privilegedPermissions,
    deploySignals: [...new Set(deploySignals)],
    checksOutPrHead,
  };
};

const summarizeRisk = (risk: JobRiskAssessment): string[] => {
  const reasons: string[] = [];
  if (risk.secrets.length > 0) reasons.push(`exposes secrets (${risk.secrets.join(", ")})`);
  if (risk.hasEnvironment) reasons.push("targets a deployment environment");
  if (risk.privilegedPermissions.length > 0) reasons.push(`requests privileged permissions (${risk.privilegedPermissions.join(", ")})`);
  if (risk.deploySignals.length > 0) reasons.push(`runs deploy/cloud actions (${risk.deploySignals.join(", ")})`);
  if (risk.checksOutPrHead) reasons.push("checks out untrusted pull_request head");
  return reasons;
};

const CODE_FETCH_RUN_PATTERN =
  /\bgit\b[^\n;|&]*\s(?:clone|fetch|pull|checkout)\b|\bgh\s+(?:repo\s+clone|pr\s+checkout)\b|\b(?:tarball|zipball)\b/i;
const PR_HEAD_PATTERN = /github\.head_ref|pull_request\.head\b|GITHUB_HEAD_REF/i;

const holdsOnlyActionsWrite = (permissions: unknown): boolean =>
  isRecord(permissions) &&
  permissions.actions === "write" &&
  Object.entries(permissions).every(([scope, level]) => scope === "actions" || level === "none");

const triggersOnlyOnClosed = (pullRequestConfig: unknown): boolean => {
  if (!isRecord(pullRequestConfig)) return false;
  const { types } = pullRequestConfig;
  return types === "closed" || (Array.isArray(types) && types.length > 0 && types.every((type) => type === "closed"));
};

/**
 * True if a `pull_request` job runs only after a merge and can do nothing but start a trusted workflow:
 * no code, no secrets, no deployment, and `actions: write` as its only permission.
 */
const isPostMergeDispatchJob = (
  job: Record<string, unknown>,
  risk: JobRiskAssessment,
  workflow: Record<string, unknown>,
  pullRequestConfig: unknown,
): boolean => {
  if (!triggersOnlyOnClosed(pullRequestConfig) || !requiresMergedPullRequest(job)) return false;
  if (risk.secrets.length > 0 || risk.hasEnvironment || risk.deploySignals.length > 0) return false;
  if (!holdsOnlyActionsWrite("permissions" in job ? job.permissions : workflow.permissions)) return false;
  // What a reusable workflow does cannot be checked from here.
  if (job.uses !== undefined || !Array.isArray(job.steps)) return false;
  // The pull request's own branch must not decide what gets started.
  const inputs: string[] = [];
  collectStrings([job.steps, job.env, workflow.env, workflow.defaults], inputs);
  if (inputs.some((text) => PR_HEAD_PATTERN.test(text))) return false;
  return job.steps.every((step: unknown) => {
    if (!isRecord(step)) return false;
    const uses = typeof step.uses === "string" ? step.uses.trim() : "";
    // A local action (`./...`) exists only after a checkout.
    if (/checkout/i.test(uses) || uses.startsWith("./")) return false;
    const strings: string[] = [];
    collectStrings(step, strings);
    return !strings.some((text) => CODE_FETCH_RUN_PATTERN.test(joinContinuedLines(text)));
  });
};

/** Audits a single GitHub Actions workflow YAML file for runner safety hazards. */
export const auditWorkflowFile = (
  file: WorkflowFileInput,
  options: WorkflowAuditOptions = {},
): readonly WorkflowAuditFinding[] => {
  const defaultBranch = options.defaultBranch ?? "main";
  const branchPrefix = options.branchPrefix ?? DEFAULT_AUDIT_BRANCH_PREFIX;
  const findings: WorkflowAuditFinding[] = [];

  let parsed: unknown;
  try {
    parsed = parseYaml(file.content);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return [
      {
        id: `workflows.parse.${file.path}`,
        category: "workflows",
        status: "fail",
        code: "DOCTOR_WORKFLOW_PARSE_ERROR",
        location: file.path,
        message: `Failed to parse workflow "${file.path}" as YAML: ${detail}`,
        remediation: `Fix YAML syntax errors in "${file.path}" so workflow safety checks can verify it.`,
      },
    ];
  }

  if (!isRecord(parsed)) {
    return [
      {
        id: `workflows.parse.${file.path}`,
        category: "workflows",
        status: "fail",
        code: "DOCTOR_WORKFLOW_PARSE_ERROR",
        location: file.path,
        message: `Workflow "${file.path}" must contain a top-level YAML mapping.`,
        remediation: `Ensure "${file.path}" is a valid GitHub Actions workflow mapping.`,
      },
    ];
  }

  const rawOn = "on" in parsed ? parsed.on : parsed.true;
  const triggers = normalizeTriggers(rawOn);
  const rawJobs = isRecord(parsed.jobs) ? parsed.jobs : {};
  const jobEntries = Object.entries(rawJobs).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]));

  // 1. Blanket `secrets: inherit` & sandcastle-runner ref pinning checks on every job.
  for (const [jobId, job] of jobEntries) {
    if (typeof job.secrets === "string" && job.secrets.trim().toLowerCase() === "inherit") {
      findings.push({
        id: `workflows.secrets-inherit.${file.path}.${jobId}`,
        category: "workflows",
        status: "fail",
        code: "DOCTOR_WORKFLOW_SECRETS_INHERIT",
        location: file.path,
        message: `Job "${jobId}" in "${file.path}" uses blanket \`secrets: inherit\`, forwarding all repository secrets without scoping.`,
        remediation: `Replace \`secrets: inherit\` in "${file.path}" (job "${jobId}") with an explicit \`secrets:\` map passing only required secrets.`,
      });
    }

    if (typeof job.uses === "string" && /sandcastle-runner\/\.github\/workflows\//i.test(job.uses)) {
      const ref = job.uses.trim();
      if (ref.endsWith(`@${PLACEHOLDER_RELEASE_SHA}`)) {
        findings.push({
          id: `workflows.placeholder-sha.${file.path}.${jobId}`,
          category: "workflows",
          status: "warn",
          code: "DOCTOR_WORKFLOW_PLACEHOLDER_SHA",
          location: file.path,
          message: `Job "${jobId}" in "${file.path}" still references placeholder commit SHA (${PLACEHOLDER_RELEASE_SHA}).`,
          remediation: `Pin "${ref.split("@")[0] ?? ref}" to a verified 40-character release commit SHA before enabling live CI runs.`,
        });
      } else if (!FULL_SHA_REF_PATTERN.test(ref)) {
        findings.push({
          id: `workflows.unpinned-ref.${file.path}.${jobId}`,
          category: "workflows",
          status: "warn",
          code: "DOCTOR_WORKFLOW_UNPINNED_REF",
          location: file.path,
          message: `Job "${jobId}" in "${file.path}" references reusable workflow "${ref}" without a 40-character commit SHA pin.`,
          remediation: `Pin "${ref.split("@")[0] ?? ref}" to an immutable 40-character commit SHA instead of a floating branch or tag.`,
        });
      }
    }
  }

  // 2. Unsafe `pull_request_target` workflows.
  if (triggers.hasPullRequestTarget) {
    const riskyPrTargetJobs: string[] = [];
    for (const [jobId, job] of jobEntries) {
      if (!canJobRunOnEvent(job, "pull_request_target")) continue;
      const risk = assessJobRisk(job, parsed);
      const reasons = summarizeRisk(risk);
      if (reasons.length > 0) {
        riskyPrTargetJobs.push(`${jobId} (${reasons.join("; ")})`);
      }
    }
    if (riskyPrTargetJobs.length > 0) {
      findings.push({
        id: `workflows.unsafe-pr-target.${file.path}`,
        category: "workflows",
        status: "fail",
        code: "DOCTOR_WORKFLOW_UNSAFE_PR_TARGET",
        location: file.path,
        message: `Workflow "${file.path}" uses \`pull_request_target\` with privileged access or PR head checkout in job(s): ${riskyPrTargetJobs.join(", ")}.`,
        remediation: `Remove \`pull_request_target\` or isolate untrusted PR checks into a secret-free \`pull_request\` workflow with \`permissions: { contents: read }\`.`,
      });
    } else {
      findings.push({
        id: `workflows.pr-target-review.${file.path}`,
        category: "workflows",
        status: "warn",
        code: "DOCTOR_WORKFLOW_PR_TARGET_REVIEW",
        location: file.path,
        message: `Workflow "${file.path}" triggers on \`pull_request_target\`. Verify it never checks out PR code or accesses privileged secrets.`,
        remediation: `Prefer \`pull_request\` with read-only permissions unless \`pull_request_target\` is strictly required.`,
      });
    }
  }

  // 3. Unsafe branch-push triggers (`on: push` matching unreviewed branches).
  if (triggers.hasPush && pushMatchesUnreviewedBranches(triggers.pushConfig, defaultBranch)) {
    const riskyPushJobs: string[] = [];
    for (const [jobId, job] of jobEntries) {
      if (!canJobRunOnEvent(job, "push")) continue;
      const risk = assessJobRisk(job, parsed);
      const reasons = summarizeRisk(risk);
      if (reasons.length > 0) {
        riskyPushJobs.push(`${jobId} (${reasons.join("; ")})`);
      }
    }
    if (riskyPushJobs.length > 0) {
      findings.push({
        id: `workflows.unsafe-push.${file.path}`,
        category: "workflows",
        status: "fail",
        code: "DOCTOR_WORKFLOW_UNSAFE_PUSH",
        location: file.path,
        message: `Workflow "${file.path}" triggers \`on: push\` for unreviewed branches (not restricted to "${defaultBranch}" or tags) while job(s) ${riskyPushJobs.join(", ")}.`,
        remediation: `Restrict \`on.push.branches\` in "${file.path}" to \`[${defaultBranch}]\` (or tag-only triggers) so unreviewed candidate branches cannot deploy or access secrets.`,
      });
    } else {
      findings.push({
        id: `workflows.broad-push.${file.path}`,
        category: "workflows",
        status: "warn",
        code: "DOCTOR_WORKFLOW_BROAD_PUSH",
        location: file.path,
        message: `Workflow "${file.path}" triggers \`on: push\` on all branches, which will also run on unreviewed agent candidate branches.`,
        remediation: `Restrict \`on.push.branches\` in "${file.path}" to \`[${defaultBranch}]\` and rely on \`pull_request\` for PR validation.`,
      });
    }
  }

  // 4. Unsafe same-repo `pull_request` workflows exposing secrets, environments, OIDC, or deploy actions.
  if (triggers.hasPullRequest) {
    const riskyPrJobs: string[] = [];
    const guardedPrJobs: string[] = [];
    for (const [jobId, job] of jobEntries) {
      if (!canJobRunOnEvent(job, "pull_request")) continue;
      const risk = assessJobRisk(job, parsed);
      const reasons = summarizeRisk(risk);
      if (reasons.length === 0 || isPostMergeDispatchJob(job, risk, parsed, triggers.pullRequestConfig)) continue;
      const target = excludesRunnerBranches(job, branchPrefix) ? guardedPrJobs : riskyPrJobs;
      target.push(`${jobId} (${reasons.join("; ")})`);
    }
    if (riskyPrJobs.length > 0) {
      findings.push({
        id: `workflows.unsafe-pr-secrets.${file.path}`,
        category: "workflows",
        status: "fail",
        code: "DOCTOR_WORKFLOW_UNSAFE_PR_SECRETS",
        location: file.path,
        message: `Workflow "${file.path}" runs on same-repo \`pull_request\` events while job(s) ${riskyPrJobs.join(", ")}. Same-repo agent PRs inherit repository secrets.`,
        remediation: `Keep \`pull_request\` workflows strictly secret-free with \`permissions: { contents: read }\` and move deployments/secrets to default-branch push or protected manual workflows.`,
      });
    } else if (guardedPrJobs.length > 0) {
      findings.push({
        id: `workflows.guarded-pr-secrets.${file.path}`,
        category: "workflows",
        status: "warn",
        code: "DOCTOR_WORKFLOW_GUARDED_PR_SECRETS",
        location: file.path,
        message: `Workflow "${file.path}" skips runner branches ("${branchPrefix}") in privileged \`pull_request\` job(s) ${guardedPrJobs.join(", ")}. This is safe only if the delivery GitHub App does not hold \`workflows: write\`, because an agent PR that can edit workflow files can remove the guard.`,
        remediation: `Confirm that the delivery GitHub App has no \`workflows: write\` permission, or move the privileged job(s) in "${file.path}" to default-branch push or protected manual workflows.`,
      });
    }
  }

  return findings;
};

/** Audits every workflow file in a repository and appends a summary pass/none finding when clean. */
export const auditWorkflows = (
  files: readonly WorkflowFileInput[],
  options: WorkflowAuditOptions = {},
): readonly WorkflowAuditFinding[] => {
  if (files.length === 0) {
    return [
      {
        id: "workflows.none",
        category: "workflows",
        status: "pass",
        code: "DOCTOR_WORKFLOWS_NONE",
        message: "No GitHub Actions workflows found under .github/workflows/.",
      },
    ];
  }

  const findings: WorkflowAuditFinding[] = [];
  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
    findings.push(...auditWorkflowFile(file, options));
  }

  const hasFailures = findings.some((finding) => finding.status === "fail");
  if (!hasFailures) {
    findings.push({
      id: "workflows.ok",
      category: "workflows",
      status: "pass",
      code: "DOCTOR_WORKFLOWS_OK",
      message: `Audited ${files.length} workflow file(s) with zero blocking safety hazards.`,
    });
  }

  return findings;
};
