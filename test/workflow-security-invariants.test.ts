/**
 * Static workflow security invariant tests for all workflows under `.github/workflows/`.
 *
 * Verifies:
 * 1. `auditWorkflows()` passes with zero failures and zero warnings across every workflow.
 * 2. Every external `uses:` is pinned to a full 40-hex commit SHA; every `actions/checkout`
 *    disables `persist-credentials`; zero `secrets: inherit`; every job has `timeout-minutes`.
 * 3. Reusable delivery workflow (`delivery.yml`):
 *    - `workflow_call` trigger ONLY (no `pull_request`, `pull_request_target`, `push`, `schedule`).
 *    - Top-level `permissions: {}`.
 *    - 5-job security boundary (`Plan & Claim`, `Engineer`, `Publish`, `Report`, `Settle Ticket`) with strict
 *      least-privilege App token scopes per job.
 *    - Zero GitHub tokens/App keys/Linear keys in EVERY Engineer job (`permissions: {}`).
 *    - Single-provider fast path AND provider-separated Engineer jobs (`implement`, `review`,
 *      `fix`, `rereview`, `pr-writer`) where NO job ever references two providers' credentials at once.
 *    - Loads execution code strictly from the released bundle (never `npm ci`/`npm install`
 *      or scripts from the consumer workspace).
 *    - Exact input/secret contract parity with `buildInitScaffold()` caller workflows.
 * 4. Standalone live-preflight workflow (`live-preflight.yml`):
 *    - `workflow_dispatch` and a weekly `schedule` are the ONLY triggers (never push, PR,
 *      pull_request_target, or workflow_call).
 *    - Protected default branch enforced before requesting any environment; typed confirmation
 *      required for every event except `schedule`.
 *    - Scheduled providers come from one repository variable, limited to the four known names.
 *    - Single dedicated environment per provider, holding ONLY that provider's credential.
 *    - Zero GitHub write credentials (`permissions: { contents: read }` max).
 * 5. Simulation CI workflow (`simulation-ci.yml`):
 *    - Zero secrets, zero environments, read-only permissions, covers every built-in preflight
 *      and delivery simulation scenario via the bundled action.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { providerSecretSlotNames } from "../src/core/action-stages.ts";
import { HARNESS_IDS, type HarnessId } from "../src/core/harness-registry.ts";
import { IMPLEMENT_SCENARIOS } from "../src/core/implement-scenarios.ts";
import { buildInitScaffold } from "../src/core/init-scaffold.ts";
import { PREFLIGHT_SCENARIOS } from "../src/core/preflight-scenarios.ts";
import { auditWorkflows, type WorkflowFileInput } from "../src/core/workflow-audit.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const workflowsDir = join(root, ".github", "workflows");

interface StepDef {
  readonly id?: string;
  readonly name?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly if?: string;
  readonly env?: Record<string, unknown>;
  readonly with?: Record<string, unknown>;
}

interface JobDef {
  readonly name?: string;
  readonly needs?: string | readonly string[];
  readonly if?: string;
  readonly environment?: string | { readonly name?: string };
  readonly "timeout-minutes"?: number;
  readonly permissions?: Record<string, string>;
  readonly env?: Record<string, string>;
  readonly outputs?: Record<string, string>;
  readonly uses?: string;
  readonly secrets?: unknown;
  readonly steps?: readonly StepDef[];
}

interface WorkflowDef {
  readonly name?: string;
  readonly on: Record<string, unknown>;
  readonly permissions?: Record<string, string>;
  readonly jobs: Record<string, JobDef>;
}

const readWorkflow = (fileName: string): { readonly raw: string; readonly parsed: WorkflowDef } => {
  const raw = readFileSync(join(workflowsDir, fileName), "utf8");
  return { raw, parsed: parseYaml(raw) as WorkflowDef };
};

const collectSecretsReferenced = (node: unknown): string[] => {
  const found = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      for (const match of value.matchAll(/\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
        if (match[1] !== undefined) found.add(match[1]);
      }
      for (const match of value.matchAll(/\bsecrets\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g)) {
        if (match[1] !== undefined) found.add(match[1]);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (typeof value === "object" && value !== null) {
      for (const item of Object.values(value)) walk(item);
    }
  };
  walk(node);
  return [...found].sort();
};

const providersForSecrets = (secretNames: readonly string[]): HarnessId[] =>
  HARNESS_IDS.filter((harness) => {
    const slots = providerSecretSlotNames(harness);
    return secretNames.some((name) => slots.includes(name));
  });

const appTokenStepsOf = (job: JobDef): StepDef[] =>
  (job.steps ?? []).filter((step) => step.uses?.startsWith("actions/create-github-app-token@"));

describe("repository-wide workflow security invariants", () => {
  const files = readdirSync(workflowsDir)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();

  const inputs: WorkflowFileInput[] = files.map((name) => ({
    path: `.github/workflows/${name}`,
    content: readFileSync(join(workflowsDir, name), "utf8"),
  }));

  it("passes auditWorkflows() cleanly with zero failures and zero warnings across every workflow", () => {
    expect(files).toEqual(
      expect.arrayContaining(["ci.yml", "container-images.yml", "delivery.yml", "live-preflight.yml", "simulation-ci.yml"]),
    );
    const findings = auditWorkflows(inputs, { defaultBranch: "main" });
    expect(findings.filter((f) => f.status === "fail")).toEqual([]);
    expect(findings.filter((f) => f.status === "warn")).toEqual([]);
    expect(findings.some((f) => f.code === "DOCTOR_WORKFLOWS_OK")).toBe(true);
  });

  it("pins every external action to a 40-hex commit SHA, disables persist-credentials, sets timeouts, and forbids secrets: inherit", () => {
    for (const file of files) {
      const { parsed } = readWorkflow(file);
      for (const [jobId, job] of Object.entries(parsed.jobs)) {
        expect(job["timeout-minutes"], `${file}:${jobId} must set timeout-minutes`).toBeGreaterThan(0);
        expect(job.secrets, `${file}:${jobId} must never use secrets: inherit`).not.toBe("inherit");

        const usesRefs = [job.uses, ...(job.steps ?? []).map((step) => step.uses)].filter(
          (ref): ref is string => ref !== undefined,
        );
        for (const ref of usesRefs) {
          if (ref === "./") continue;
          expect(ref, `${file}:${jobId} must pin ${ref} to a 40-hex commit SHA`).toMatch(
            /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/,
          );
        }

        for (const step of (job.steps ?? []).filter((s) => s.uses?.startsWith("actions/checkout@"))) {
          expect(step.with?.["persist-credentials"], `${file}:${jobId} checkout must disable persist-credentials`).toBe(
            false,
          );
        }
      }
    }
  });
});

describe("reusable 5-job delivery workflow (.github/workflows/delivery.yml)", () => {
  const { raw, parsed } = readWorkflow("delivery.yml");

  it("triggers exclusively on workflow_call and denies all default permissions", () => {
    expect(Object.keys(parsed.on)).toEqual(["workflow_call"]);
    expect(parsed.on).not.toHaveProperty("pull_request");
    expect(parsed.on).not.toHaveProperty("pull_request_target");
    expect(parsed.on).not.toHaveProperty("push");
    expect(parsed.on).not.toHaveProperty("schedule");
    expect(parsed.on).not.toHaveProperty("workflow_run");
    expect(parsed.permissions).toEqual({});
  });

  it("never executes npm install/ci or scripts from the consumer checkout", () => {
    for (const [jobId, job] of Object.entries(parsed.jobs)) {
      for (const step of job.steps ?? []) {
        const cmd = step.run ?? "";
        expect(cmd, `${jobId} must never install packages from consumer workspace`).not.toMatch(/\bnpm\s+(?:ci|install|i)\b/);
        expect(cmd, `${jobId} must never run consumer npx scripts`).not.toMatch(/\bnpx\b/);
      }
    }
  });

  it("scopes Job 1 (plan-claim) to read + issues:write App token with zero provider or review-app secrets", () => {
    const job = parsed.jobs["plan-claim"];
    expect(job).toBeDefined();
    if (job === undefined) return;
    expect(job.permissions).toEqual({ contents: "read" });

    const secrets = collectSecretsReferenced(job);
    expect(providersForSecrets(secrets)).toEqual([]);
    expect(secrets).not.toContain("SANDCASTLE_REVIEW_APP_CLIENT_ID");
    expect(secrets).not.toContain("SANDCASTLE_REVIEW_APP_PRIVATE_KEY");
    expect(secrets).toEqual(expect.arrayContaining(["SANDCASTLE_APP_CLIENT_ID", "SANDCASTLE_APP_PRIVATE_KEY"]));

    const tokenSteps = appTokenStepsOf(job);
    expect(tokenSteps).toHaveLength(1);
    const tokenWith = tokenSteps[0]?.with ?? {};
    expect(tokenWith["permission-contents"]).toBe("read");
    expect(tokenWith["permission-issues"]).toBe("write");
    expect(tokenWith["permission-pull-requests"]).toBe("read");
    expect(tokenWith["permission-checks"]).toBe("read");
    expect(tokenWith["permission-contents"]).not.toBe("write");
    expect(tokenWith["permission-pull-requests"]).not.toBe("write");
    expect(tokenWith["permission-checks"]).not.toBe("write");
  });

  it("enforces zero GitHub credentials and at-most-one provider secret across EVERY Engineer job (single-provider and provider-separated)", () => {
    const engineerJobIds = Object.keys(parsed.jobs).filter((id) => id.startsWith("engineer-"));
    // 4 single-provider fast-path jobs + 4 of each provider-separated role job (implement, review, pr-writer, and 3 rounds of fix + rereview)
    expect(engineerJobIds).toHaveLength(4 + 4 * (3 + 3 * 2));
    expect(engineerJobIds).toEqual(
      expect.arrayContaining([
        "engineer-claude",
        "engineer-codex",
        "engineer-antigravity",
        "engineer-opencode",
        "engineer-implement-claude",
        "engineer-implement-codex",
        "engineer-implement-antigravity",
        "engineer-implement-opencode",
        "engineer-review-claude",
        "engineer-review-codex",
        "engineer-review-antigravity",
        "engineer-review-opencode",
        "engineer-fix-claude",
        "engineer-fix-codex",
        "engineer-fix-antigravity",
        "engineer-fix-opencode",
        "engineer-rereview-claude",
        "engineer-rereview-codex",
        "engineer-rereview-antigravity",
        "engineer-rereview-opencode",
        "engineer-pr-writer-claude",
        "engineer-pr-writer-codex",
        "engineer-pr-writer-antigravity",
        "engineer-pr-writer-opencode",
      ]),
    );

    for (const jobId of engineerJobIds) {
      const job = parsed.jobs[jobId];
      expect(job).toBeDefined();
      if (job === undefined) continue;
      expect(job.permissions, `${jobId} must have empty permissions`).toEqual({});
      expect(appTokenStepsOf(job), `${jobId} must never mint a GitHub App token`).toEqual([]);

      const secrets = collectSecretsReferenced(job);
      expect(secrets, `${jobId} must never reference GitHub or Linear secrets`).not.toContain("GITHUB_TOKEN");
      expect(secrets).not.toContain("SANDCASTLE_APP_CLIENT_ID");
      expect(secrets).not.toContain("SANDCASTLE_APP_PRIVATE_KEY");
      expect(secrets).not.toContain("SANDCASTLE_REVIEW_APP_CLIENT_ID");
      expect(secrets).not.toContain("SANDCASTLE_REVIEW_APP_PRIVATE_KEY");
      expect(secrets).not.toContain("LINEAR_API_KEY");

      // Strict single-provider invariant: no job may ever hold two providers' credentials at once.
      const providers = providersForSecrets(secrets);
      expect(providers.length, `${jobId} holds multiple providers' credentials: ${providers.join(", ")}`).toBe(1);

      // Must never reference `github.token` anywhere in Engineer.
      expect(JSON.stringify(job)).not.toContain("github.token");
    }
  });

  it("passes every billing mode of a provider wherever it passes one, so no mode silently reads as missing", () => {
    for (const file of ["delivery.yml", "live-preflight.yml"]) {
      for (const [jobId, job] of Object.entries(readWorkflow(file).parsed.jobs)) {
        const secrets = collectSecretsReferenced(job);
        for (const provider of providersForSecrets(secrets)) {
          expect(secrets, `${file}:${jobId}`).toEqual(expect.arrayContaining([...providerSecretSlotNames(provider)]));
        }
      }
    }
  });

  it("scopes Job 3 (publish) to contents/PR/issues write ONLY (never checks:write) with zero provider, Linear, or review-app secrets", () => {
    const job = parsed.jobs.publish;
    expect(job).toBeDefined();
    if (job === undefined) return;
    expect(job.permissions).toEqual({ contents: "read" });

    const secrets = collectSecretsReferenced(job);
    expect(providersForSecrets(secrets)).toEqual([]);
    expect(secrets).not.toContain("LINEAR_API_KEY");
    expect(secrets).not.toContain("SANDCASTLE_REVIEW_APP_CLIENT_ID");
    expect(secrets).not.toContain("SANDCASTLE_REVIEW_APP_PRIVATE_KEY");
    expect(secrets).toEqual(["SANDCASTLE_APP_CLIENT_ID", "SANDCASTLE_APP_PRIVATE_KEY"]);

    const tokenSteps = appTokenStepsOf(job);
    expect(tokenSteps).toHaveLength(1);
    const tokenWith = tokenSteps[0]?.with ?? {};
    expect(tokenWith["permission-contents"]).toBe("write");
    expect(tokenWith["permission-pull-requests"]).toBe("write");
    expect(tokenWith["permission-issues"]).toBe("write");
    expect(tokenWith["permission-checks"]).toBeUndefined();
  });

  it("scopes Job 4 (report) exclusively to checks:write (+ PR read) using the dedicated review App", () => {
    const job = parsed.jobs.report;
    expect(job).toBeDefined();
    if (job === undefined) return;
    expect(job.permissions).toEqual({});

    const secrets = collectSecretsReferenced(job);
    expect(providersForSecrets(secrets)).toEqual([]);
    expect(secrets).toEqual(["SANDCASTLE_REVIEW_APP_CLIENT_ID", "SANDCASTLE_REVIEW_APP_PRIVATE_KEY"]);

    const tokenSteps = appTokenStepsOf(job);
    expect(tokenSteps).toHaveLength(1);
    const tokenWith = tokenSteps[0]?.with ?? {};
    expect(tokenWith["permission-checks"]).toBe("write");
    expect(tokenWith["permission-pull-requests"]).toBe("read");
    expect(tokenWith["permission-contents"]).toBeUndefined();
    expect(tokenWith["permission-issues"]).toBeUndefined();
  });

  it("scopes Job 5 (settle) exclusively to issues:write using the delivery App, with no checkout or review-app secrets", () => {
    const job = parsed.jobs.settle;
    expect(job).toBeDefined();
    if (job === undefined) return;
    expect(job.name).toBe("Settle Ticket");
    expect(job.permissions).toEqual({});
    expect(collectSecretsReferenced(job)).toEqual(["LINEAR_API_KEY", "SANDCASTLE_APP_CLIENT_ID", "SANDCASTLE_APP_PRIVATE_KEY"]);

    const tokenSteps = appTokenStepsOf(job);
    expect(tokenSteps).toHaveLength(1);
    expect(tokenSteps[0]?.if).toBe("inputs.mode == 'live'");
    const scopes = Object.entries(tokenSteps[0]?.with ?? {}).filter(([name]) => name.startsWith("permission-"));
    expect(scopes).toEqual([["permission-issues", "write"]]);

    // Trusted bundle only: no checkout, and no artifact an Engineer job could have written.
    const steps = job.steps ?? [];
    expect(steps.filter((step) => step.uses?.startsWith("actions/checkout@"))).toEqual([]);
    expect(steps.filter((step) => step.uses?.startsWith("actions/download-artifact@")).map((step) => step.with?.name)).toEqual([
      "sandcastle-runner-bundle",
    ]);
    const simulated = steps.find((step) => step.if === "inputs.mode == 'simulated'");
    expect(simulated?.env?.INPUT_STAGE).toBe("settle");
    expect(Object.keys(simulated?.env ?? {}).filter((name) => /TOKEN|KEY|SECRET/.test(name))).toEqual([]);
  });

  it("settles every claimed ticket from trusted job results, whatever happened upstream", () => {
    const job = parsed.jobs.settle;
    expect(job?.if).toBe("always() && needs.plan-claim.outputs.should_run == 'true'");
    // Every other job is a direct dependency, so `toJSON(needs)` names whichever one stopped.
    // The two drain jobs come after it: they need a queue with no running ticket in it.
    const later = ["settle", "stack-drain", "stack-continue"];
    expect([job?.needs ?? []].flat().sort()).toEqual(Object.keys(parsed.jobs).filter((id) => !later.includes(id)).sort());

    expect(parsed.jobs["plan-claim"]?.outputs?.tracker_config).toBe("${{ steps.plan.outputs.tracker_config }}");
    const actionSteps = (job?.steps ?? []).filter((step) => (step.run ?? "").includes("action/index.js"));
    expect(actionSteps).toHaveLength(2);
    for (const step of actionSteps) {
      expect(step.env?.INPUT_TICKET).toBe("${{ needs.plan-claim.outputs.ticket_id }}");
      expect(step.env?.["INPUT_TRACKER-CONFIG"]).toBe("${{ needs.plan-claim.outputs.tracker_config }}");
      expect(step.env?.["INPUT_JOB-RESULTS"]).toBe("${{ toJSON(needs) }}");
    }
  });

  it("scopes Drain to Publish's write scopes plus LINEAR_API_KEY on live runs, with no checkout, provider credential, or agent-written artifact", () => {
    const job = parsed.jobs["stack-drain"];
    expect(job?.permissions).toEqual({});
    expect([job?.needs ?? []].flat()).toEqual(["plan-claim", "settle"]);
    expect(job?.if?.replace(/\s+/g, " ").trim()).toBe(
      "always() && needs.plan-claim.result == 'success' && needs.plan-claim.outputs.auto_drain == 'true'",
    );
    expect(collectSecretsReferenced(job)).toEqual(["LINEAR_API_KEY", "SANDCASTLE_APP_CLIENT_ID", "SANDCASTLE_APP_PRIVATE_KEY"]);
    const scopesOf = (jobId: string) =>
      Object.fromEntries(
        appTokenStepsOf(parsed.jobs[jobId] ?? {}).flatMap((step) =>
          Object.entries(step.with ?? {}).filter(([name]) => name.startsWith("permission-")),
        ),
      );
    expect(scopesOf("stack-drain")).toEqual({ ...scopesOf("publish"), "permission-checks": "read", "permission-statuses": "read" });
    const steps = job?.steps ?? [];
    expect(steps.filter((step) => step.uses?.startsWith("actions/checkout@"))).toEqual([]);
    expect(steps.filter((step) => step.uses?.startsWith("actions/download-artifact@")).map((step) => step.with?.name)).toEqual([
      "sandcastle-runner-bundle",
      "delivery-plan",
    ]);
    const simulated = steps.find((step) => step.if === "inputs.mode == 'simulated'");
    expect(simulated?.env?.INPUT_STAGE).toBe("drain");
    expect(Object.keys(simulated?.env ?? {}).filter((name) => /TOKEN|KEY|SECRET/.test(name))).toEqual([]);
    const live = steps.find((step) => step.id === "drain-live");
    expect(live?.if).toBe("inputs.mode == 'live'");
    expect(live?.env?.LINEAR_API_KEY).toBe("${{ secrets.LINEAR_API_KEY }}");
  });

  it("exposes LINEAR_API_KEY strictly to live Plan & Claim, Settle Ticket, and Drain Stack Queue, and keeps Drain After Merge secret-free", () => {
    const jobsWithLinearKey = Object.entries(parsed.jobs)
      .filter(([, job]) => collectSecretsReferenced(job).includes("LINEAR_API_KEY"))
      .map(([jobId]) => jobId)
      .sort();
    expect(jobsWithLinearKey).toEqual(["plan-claim", "settle", "stack-drain"]);

    for (const jobId of jobsWithLinearKey) {
      const steps = parsed.jobs[jobId]?.steps ?? [];
      const stepsWithLinearKey = steps.filter((step) => collectSecretsReferenced(step).includes("LINEAR_API_KEY"));
      expect(stepsWithLinearKey, `${jobId} must expose LINEAR_API_KEY only on its single live stage step`).toHaveLength(1);
      expect(stepsWithLinearKey[0]?.if, `${jobId} must expose LINEAR_API_KEY only in live mode`).toBe("inputs.mode == 'live'");
    }

    for (const forbiddenJobId of ["publish", "report", "stack-record", "stack-continue"]) {
      const job = parsed.jobs[forbiddenJobId];
      expect(job, `expected job ${forbiddenJobId}`).toBeDefined();
      expect(collectSecretsReferenced(job), `${forbiddenJobId} must never reference LINEAR_API_KEY`).not.toContain("LINEAR_API_KEY");
      expect(JSON.stringify(job), `${forbiddenJobId} must never mention LINEAR_API_KEY`).not.toContain("LINEAR_API_KEY");
    }

    for (const tracker of ["github-issues", "linear"] as const) {
      const scaffold = buildInitScaffold({
        tracker,
        checkCommand: "npm test",
        reviewApp: "my-review-app",
        drainAfterMerge: true,
      });
      expect(scaffold.ok, `expected ${tracker} drain-after-merge scaffold to succeed`).toBe(true);
      if (!scaffold.ok) continue;
      const drainAfterMerge = scaffold.files.find((file) => file.path === ".github/workflows/drain-after-merge.yml");
      expect(drainAfterMerge).toBeDefined();
      const parsedDrain = parseYaml(drainAfterMerge?.content ?? "") as WorkflowDef;
      expect(parsedDrain.permissions).toEqual({});
      expect(collectSecretsReferenced(parsedDrain)).toEqual([]);
      expect(drainAfterMerge?.content).not.toContain("LINEAR_API_KEY");
      expect(drainAfterMerge?.content).not.toContain("actions/checkout");
      expect(Object.keys(parsedDrain.jobs)).toEqual(["start"]);
      expect(parsedDrain.jobs.start?.permissions).toEqual({ actions: "write" });
    }
  });

  it("saves the fix budget before Settle releases the ticket, from the same job results and with contents:write only", () => {
    const job = parsed.jobs["stack-record"];
    expect(job?.permissions).toEqual({});
    // Settle waits for it, and it must see every job Settle sees.
    const settleNeeds = [parsed.jobs.settle?.needs ?? []].flat();
    expect(settleNeeds).toContain("stack-record");
    expect([job?.needs ?? []].flat()).toEqual(settleNeeds.filter((id) => id !== "stack-record"));
    expect(job?.if).toContain("needs.plan-claim.outputs.auto_drain == 'true'");
    expect(collectSecretsReferenced(job)).toEqual(["SANDCASTLE_APP_CLIENT_ID", "SANDCASTLE_APP_PRIVATE_KEY"]);
    const [token] = appTokenStepsOf(job ?? {});
    expect(Object.entries(token?.with ?? {}).filter(([name]) => name.startsWith("permission-"))).toEqual([["permission-contents", "write"]]);
    expect((job?.steps ?? []).filter((step) => step.uses?.startsWith("actions/checkout@"))).toEqual([]);
    expect((job?.steps ?? []).at(-1)?.env?.["INPUT_JOB-RESULTS"]).toBe("${{ toJSON(needs) }}");
  });

  it("lets only Continue Drain start a workflow, with a token that can do nothing else", () => {
    const starters = Object.entries(parsed.jobs).filter(([, job]) => JSON.stringify(job).includes("permission-actions"));
    expect(starters.map(([jobId]) => jobId)).toEqual(["stack-continue"]);
    const job = parsed.jobs["stack-continue"];
    expect(job?.permissions).toEqual({});
    expect(collectSecretsReferenced(job)).toEqual(["SANDCASTLE_APP_CLIENT_ID", "SANDCASTLE_APP_PRIVATE_KEY"]);
    const [token] = appTokenStepsOf(job ?? {});
    expect(Object.entries(token?.with ?? {}).filter(([name]) => name.startsWith("permission-"))).toEqual([["permission-actions", "write"]]);
    for (const needed of ["!cancelled()", "inputs.mode == 'live'", "needs.stack-drain.result == 'success'", "outputs.continue == 'true'"]) {
      expect(job?.if).toContain(needed);
    }
    // No job may ask the caller for more than contents:read, or every existing caller would fail at startup.
    for (const [jobId, { permissions }] of Object.entries(parsed.jobs)) {
      expect([{}, { contents: "read" }], jobId).toContainEqual(permissions);
    }
  });

  it("hands the drain stages every value they read (#21)", () => {
    const envsOf = (jobId: string, stage: string) =>
      (parsed.jobs[jobId]?.steps ?? []).filter((step) => step.env?.INPUT_STAGE === stage).map((step) => step.env ?? {});
    const count = "${{ github.event.inputs['drain-count'] }}";
    for (const env of envsOf("plan-claim", "plan-claim")) {
      expect(env).toMatchObject({ "INPUT_STACK-DRAIN": "${{ inputs.stack-drain }}", "INPUT_DRAIN-COUNT": count });
    }
    const drains = envsOf("stack-drain", "drain");
    expect(drains).toHaveLength(2);
    for (const env of drains) {
      expect(env).toMatchObject({
        INPUT_TICKET: "${{ inputs.issue }}",
        "INPUT_DRAIN-COUNT": count,
        "INPUT_REVIEW-APP": "${{ inputs.review-app }}",
        "INPUT_CHECK-NAME": "${{ inputs.review-check-name }}",
        "INPUT_SETTLE-RESULT": "${{ needs.settle.result }}",
        "INPUT_SETTLE-STAGE": "${{ needs.settle.outputs.stage }}",
        "INPUT_SETTLE-REASON": "${{ needs.settle.outputs.reason }}",
      });
    }
    expect(envsOf("stack-continue", "continue-drain")).toEqual([
      expect.objectContaining({
        "INPUT_DRAIN-COUNT": "${{ needs.stack-drain.outputs.drain_count }}",
        "INPUT_EVENT-INPUTS": "${{ toJSON(github.event.inputs) }}",
      }),
    ]);
    expect(Object.keys(parsed.jobs.settle?.outputs ?? {})).toEqual(["stage", "reason"]);
    for (const provider of ["claude", "codex", "antigravity", "opencode"]) {
      expect(parsed.jobs[`engineer-${provider}`]?.outputs?.fix_cycles_run).toBe("${{ steps.eng-live.outputs.fix_cycles_run }}");
    }
    const upload = parsed.jobs["plan-claim"]?.steps?.find((step) => step.with?.name === "delivery-plan");
    expect(upload?.if).toContain("steps.plan.outputs.auto_drain == 'true'");
  });

  it("reports why each Engineer job failed straight from its live step, and lets no job condition or script act on it", () => {
    const engineerJobs = Object.entries(parsed.jobs).filter(([jobId]) => jobId.startsWith("engineer-"));
    expect(engineerJobs).toHaveLength(40);
    for (const [jobId, job] of engineerJobs) {
      // A later step never runs once the live step fails, so the output must name the live step itself.
      const live = (job.steps ?? []).find((step) => step.env?.INPUT_MODE === "live");
      expect(live?.id, `${jobId} must give its live step an ID`).toMatch(/-live$/);
      expect(job.outputs?.failure_kind, jobId).toBe(`\${{ steps.${live?.id ?? ""}.outputs.failure_kind }}`);
    }
    // It is only for the comment: Settle Ticket reads it through `toJSON(needs)`, and nothing else reads it at all.
    for (const [jobId, { outputs, ...rest }] of Object.entries(parsed.jobs)) {
      expect(JSON.stringify(rest), `${jobId} must not read failure_kind`).not.toContain("failure_kind");
      if (!jobId.startsWith("engineer-")) expect(outputs ?? {}, jobId).not.toHaveProperty("failure_kind");
    }
    const actionManifest = parseYaml(readFileSync(join(root, "action.yml"), "utf8")) as { readonly outputs: Record<string, unknown> };
    expect(actionManifest.outputs).toHaveProperty("failure_kind");
  });

  it("never interpolates an expression into a shell script", () => {
    for (const [jobId, job] of Object.entries(parsed.jobs)) {
      for (const step of job.steps ?? []) expect(step.run ?? "", `${jobId} must pass values through env`).not.toContain("${{");
    }
  });

  it("uses always() on every job that has a conditional job anywhere upstream", () => {
    // Without a status function GitHub adds an implicit success(), which skips a job when ANY
    // ancestor was skipped. Unused provider jobs are always skipped, so Report never ran.
    const { jobs } = parsed;
    const ancestorsOf = (jobId: string, seen = new Set<string>()): ReadonlySet<string> => {
      for (const parent of [jobs[jobId]?.needs ?? []].flat()) {
        if (seen.has(parent)) continue;
        seen.add(parent);
        ancestorsOf(parent, seen);
      }
      return seen;
    };
    const affected = Object.keys(jobs).filter((jobId) =>
      [...ancestorsOf(jobId)].some((ancestor) => jobs[ancestor]?.if !== undefined),
    );
    expect(affected).toEqual(expect.arrayContaining(["publish", "report", "settle"]));
    for (const jobId of affected) {
      expect(jobs[jobId]?.if, `${jobId} would be skipped with its skipped ancestors`).toMatch(/^always\(\) &&/);
    }
    // always() also runs after failures, so Report must require a successful Publish itself.
    expect(jobs.report?.if).toContain("needs.publish.result == 'success'");
  });

  it("matches every input and secret emitted by buildInitScaffold() caller workflows", () => {
    const callConfig = parsed.on.workflow_call as {
      readonly inputs: Record<string, unknown>;
      readonly secrets: Record<string, unknown>;
    };
    const declaredInputs = new Set(Object.keys(callConfig.inputs));
    const declaredSecrets = new Set(Object.keys(callConfig.secrets));

    const scaffold = buildInitScaffold({
      tracker: "linear",
      implementHarness: "opencode",
      reviewHarness: "codex",
      checkCommand: "npm run check",
    });
    expect(scaffold.ok).toBe(true);
    if (!scaffold.ok) return;
    const callerWorkflow = scaffold.files.find((f) => f.kind === "workflow");
    expect(callerWorkflow).toBeDefined();
    const callerParsed = parseYaml(callerWorkflow?.content ?? "") as {
      readonly jobs: Record<
        string,
        { readonly uses: string; readonly with: Record<string, unknown>; readonly secrets: Record<string, unknown> }
      >;
    };
    const callerJob = Object.values(callerParsed.jobs)[0];
    expect(callerJob?.uses).toContain("/.github/workflows/delivery.yml@");

    for (const inputKey of Object.keys(callerJob?.with ?? {})) {
      expect(declaredInputs.has(inputKey), `delivery.yml missing scaffold input "${inputKey}"`).toBe(true);
    }
    for (const secretKey of Object.keys(callerJob?.secrets ?? {})) {
      expect(declaredSecrets.has(secretKey), `delivery.yml missing scaffold secret "${secretKey}"`).toBe(true);
    }
    expect(raw).not.toContain("secrets: inherit");
  });

  it("hands simulated-review to Plan & Claim in both modes, so a live run can refuse it before claiming (#22)", () => {
    const inputs = (parsed.on.workflow_call as { readonly inputs: Record<string, { readonly default?: unknown }> }).inputs;
    expect(inputs["simulated-review"]?.default).toBe("approve");
    const planSteps = (parsed.jobs["plan-claim"]?.steps ?? []).filter((step) => step.env?.INPUT_STAGE === "plan-claim");
    expect(planSteps.map((step) => step.env?.INPUT_MODE)).toEqual(["simulated", "live"]);
    for (const step of planSteps) {
      expect(step.env?.["INPUT_SIMULATED-REVIEW"]).toBe("${{ inputs.simulated-review }}");
    }
  });

  it("hands review-app (as a non-secret input) and review-check-name to live Plan & Claim (#43)", () => {
    const callConfig = parsed.on.workflow_call as {
      readonly inputs: Record<string, { readonly type?: string; readonly default?: unknown }>;
      readonly secrets: Record<string, unknown>;
    };
    expect(callConfig.inputs["review-app"]).toMatchObject({ type: "string", default: "" });
    expect(callConfig.secrets).not.toHaveProperty("review-app");
    expect(callConfig.secrets).not.toHaveProperty("SANDCASTLE_REVIEW_APP");

    const livePlanStep = (parsed.jobs["plan-claim"]?.steps ?? []).find(
      (step) => step.env?.INPUT_STAGE === "plan-claim" && step.env.INPUT_MODE === "live",
    );
    expect(livePlanStep).toBeDefined();
    expect(livePlanStep?.env?.["INPUT_REVIEW-APP"]).toBe("${{ inputs.review-app }}");
    expect(livePlanStep?.env?.["INPUT_CHECK-NAME"]).toBe("${{ inputs.review-check-name }}");
  });

  it("declares allow-unprotected-default-branch (boolean, default false) and passes it to Plan & Claim (#71)", () => {
    const callConfig = parsed.on.workflow_call as {
      readonly inputs: Record<string, { readonly type?: string; readonly required?: boolean; readonly default?: unknown }>;
    };
    expect(callConfig.inputs["allow-unprotected-default-branch"]).toMatchObject({
      type: "boolean",
      required: false,
      default: false,
    });

    const planSteps = (parsed.jobs["plan-claim"]?.steps ?? []).filter((step) => step.env?.INPUT_STAGE === "plan-claim");
    expect(planSteps.map((step) => step.env?.INPUT_MODE)).toEqual(["simulated", "live"]);
    for (const step of planSteps) {
      expect(step.env?.["INPUT_ALLOW-UNPROTECTED-DEFAULT-BRANCH"]).toBe("${{ inputs.allow-unprotected-default-branch }}");
    }

    const actionManifest = parseYaml(readFileSync(join(root, "action.yml"), "utf8")) as {
      readonly inputs: Record<string, { readonly required?: boolean; readonly default?: unknown }>;
    };
    expect(actionManifest.inputs["allow-unprotected-default-branch"]).toMatchObject({
      required: false,
      default: "false",
    });
  });

  it("checks out _runner using job.workflow_repository and job.workflow_sha (never caller github.workflow_*) (SPEC-2)", () => {
    const planJob = parsed.jobs["plan-claim"];
    expect(planJob).toBeDefined();
    const runnerCheckout = (planJob?.steps ?? []).find((step) => step.with?.path === "_runner");
    expect(runnerCheckout).toBeDefined();
    expect(runnerCheckout?.with?.repository).toBe("${{ job.workflow_repository }}");
    expect(runnerCheckout?.with?.ref).toBe("${{ job.workflow_sha }}");
    expect(raw).not.toContain("github.workflow_ref");
    expect(raw).not.toContain("github.workflow_sha");
  });

  it("enforces fail-closed provider-separated DAG needs, approval gates, and config snapshot propagation (STD-2, SPEC-3, SPEC-6, STD-7)", () => {
    const suffixes = ["claude", "codex", "antigravity", "opencode"];
    const fixJobs = ["fix", "fix-2", "fix-3"].flatMap((stage) => suffixes.map((suffix) => `engineer-${stage}-${suffix}`));
    const rereviewJobs = fixJobs.map((id) => id.replace("-fix-", "-rereview-"));
    const implementJobs = [
      "engineer-implement-claude",
      "engineer-implement-codex",
      "engineer-implement-antigravity",
      "engineer-implement-opencode",
    ];

    for (const id of rereviewJobs) {
      expect(parsed.jobs[id]?.outputs, id).toEqual({
        needs_fix: "${{ steps.rereview.outputs.needs_fix }}",
        approved: "${{ steps.rereview.outputs.approved }}",
        failure_kind: "${{ steps.rereview-live.outputs.failure_kind }}",
      });
    }
    for (const suffix of suffixes) {
      const reviewJob = parsed.jobs[`engineer-review-${suffix}`];
      expect(reviewJob?.outputs?.needs_fix).toBeDefined();
      expect(reviewJob?.outputs?.approved).toBeDefined();

      const prWriterJob = parsed.jobs[`engineer-pr-writer-${suffix}`];
      const prNeeds = Array.isArray(prWriterJob?.needs) ? prWriterJob.needs : [];
      expect(prNeeds).toEqual(expect.arrayContaining([...fixJobs, ...rereviewJobs]));
      expect(prWriterJob?.if).toContain(".outputs.approved == 'true'");
    }

    const publishJob = parsed.jobs.publish;
    const pubNeeds = Array.isArray(publishJob?.needs) ? publishJob.needs : [];
    expect(pubNeeds).toEqual(expect.arrayContaining([...implementJobs, ...fixJobs, ...rereviewJobs]));
    expect(publishJob?.if).toContain("result == 'success'");
    expect(publishJob?.if).toContain("engineer-pr-writer-claude");

    // Downstream jobs read the consumer config snapshot from plan-claim's artifact, found through INPUT_ARTIFACT-DIR.
    // Settle must also work when that artifact was never uploaded, so it reads plan-claim's job outputs (tested above).
    // Continue Drain reads no config at all.
    for (const jobId of Object.keys(parsed.jobs)) {
      if (jobId === "plan-claim" || jobId === "settle" || jobId === "stack-continue") continue;
      const job = parsed.jobs[jobId];
      const actionSteps = (job?.steps ?? []).filter((s) => (s.run ?? "").includes("action/index.js"));
      expect(actionSteps.length, `${jobId} should have action steps`).toBeGreaterThan(0);
      for (const step of actionSteps) {
        expect(step.env?.["INPUT_ARTIFACT-DIR"], `${jobId} step "${step.name ?? ""}" must pass INPUT_ARTIFACT-DIR`).toBeDefined();
        expect(step.env?.["INPUT_CONFIG-PATH"], `${jobId} step "${step.name ?? ""}" must not override the snapshot`).toBeUndefined();
      }
    }
  });
});

describe("fix rounds in the delivery workflow (#20)", () => {
  const { raw, parsed } = readWorkflow("delivery.yml");
  const artifactSteps = (job: JobDef | undefined, action: "upload" | "download"): StepDef[] =>
    (job?.steps ?? []).filter((step) => step.uses?.startsWith(`actions/${action}-artifact@`));

  it("chains each round to the one before it through artifacts no other round writes", () => {
    for (const suffix of ["claude", "codex", "antigravity", "opencode"]) {
      for (const round of [1, 2, 3]) {
        const infix = round === 1 ? "" : `${String(round)}-`;
        const review = round === 1 ? "engineer-review" : `engineer-rereview-${String(round - 1)}`;
        const fix = `engineer-fix-${String(round)}`;
        const fixJob = parsed.jobs[`engineer-fix-${infix}${suffix}`];
        const rereviewJob = parsed.jobs[`engineer-rereview-${infix}${suffix}`];
        expect(fixJob?.env).toEqual({ REVIEW_ARTIFACT: review, FIX_ARTIFACT: fix });
        expect(rereviewJob?.env).toEqual({ FIX_ARTIFACT: fix, REREVIEW_ARTIFACT: `engineer-rereview-${String(round)}` });
        expect(artifactSteps(fixJob, "download").map((step) => step.with?.name)).toEqual(["sandcastle-runner-bundle", "${{ env.REVIEW_ARTIFACT }}"]);
        expect(artifactSteps(fixJob, "upload").map((step) => step.with?.name)).toEqual([
          "${{ env.FIX_ARTIFACT }}",
          "engineer-diagnostics-${{ github.job }}",
        ]);
        expect(artifactSteps(rereviewJob, "download").map((step) => step.with?.name)).toEqual(["sandcastle-runner-bundle", "${{ env.FIX_ARTIFACT }}"]);
      }
    }
  });

  it("uploads what PR copy and Publish read only after an approval", () => {
    const uploads = Object.entries(parsed.jobs).flatMap(([jobId, job]) =>
      artifactSteps(job, "upload")
        .filter((step) => ["engineer-approved", "engineer-output"].includes(String(step.with?.name)))
        .map((step) => ({ jobId, step })),
    );
    expect(uploads.length).toBeGreaterThan(0);
    for (const { jobId, step } of uploads) {
      // PR copy starts only from an approval (its job condition), so its own upload has no condition.
      if (jobId.startsWith("engineer-pr-writer-")) continue;
      expect(step.if, jobId).toMatch(/^steps\.\w+\.outputs\.approved == 'true'/);
    }
    for (const suffix of ["claude", "codex", "antigravity", "opencode"]) {
      const downloads = artifactSteps(parsed.jobs[`engineer-pr-writer-${suffix}`], "download").map((step) => step.with?.name);
      expect(downloads).toEqual(["sandcastle-runner-bundle", "engineer-approved"]);
    }
  });

  it("uploads separate short-retention redacted Engineer diagnostics with always() and never downloads them in Publish, Report, Settle, or Drain", () => {
    const engineerJobIds = Object.keys(parsed.jobs).filter((id) => id.startsWith("engineer-"));
    expect(engineerJobIds).toHaveLength(40);

    for (const jobId of engineerJobIds) {
      const job = parsed.jobs[jobId];
      const liveSteps = (job?.steps ?? []).filter((step) => step.env?.INPUT_MODE === "live");
      expect(liveSteps, `${jobId} should have one live step`).toHaveLength(1);
      expect(liveSteps[0]?.env?.["INPUT_DIAGNOSTICS-DIR"], `${jobId} must use a separate diagnostics dir`).toBe(
        "${{ runner.temp }}/engineer-diagnostics",
      );
      expect(liveSteps[0]?.env?.["INPUT_DIAGNOSTICS-DIR"]).not.toBe(liveSteps[0]?.env?.["INPUT_ARTIFACT-DIR"]);

      const diagUploads = artifactSteps(job, "upload").filter(
        (step) => typeof step.with?.name === "string" && step.with.name.startsWith("engineer-diagnostics"),
      );
      expect(diagUploads, `${jobId} must upload a diagnostics artifact`).toHaveLength(1);
      expect(diagUploads[0]?.if).toBe("always() && inputs.mode == 'live'");
      expect(diagUploads[0]?.with?.name).toBe("engineer-diagnostics-${{ github.job }}");
      expect(diagUploads[0]?.with?.path).toBe("${{ runner.temp }}/engineer-diagnostics");
      expect(diagUploads[0]?.with?.["if-no-files-found"]).toBe("ignore");
      const retention = Number(diagUploads[0]?.with?.["retention-days"]);
      expect(retention).toBeGreaterThanOrEqual(1);
      expect(retention).toBeLessThanOrEqual(7);
    }

    // Strict boundary isolation: NO job anywhere in delivery.yml may ever download engineer-diagnostics.
    for (const [jobId, job] of Object.entries(parsed.jobs)) {
      const downloads = artifactSteps(job, "download");
      for (const step of downloads) {
        const artifactName = typeof step.with?.name === "string" ? step.with.name : "";
        expect(artifactName, `${jobId} must never download Engineer diagnostic artifacts`).not.toMatch(/diagnostic/i);
      }
    }
  });

  it("stays inside GitHub's limits for workflow file size and expression length", () => {
    expect(Buffer.byteLength(raw)).toBeLessThan(500_000);
    for (const [jobId, job] of Object.entries(parsed.jobs)) expect((job.if ?? "").length, jobId).toBeLessThan(21_000);
  });
});

describe("standalone live-preflight workflow (.github/workflows/live-preflight.yml)", () => {
  const { raw, parsed } = readWorkflow("live-preflight.yml");
  const guardRun = (): string =>
    (parsed.jobs["verify-guard"]?.steps ?? []).map((step) => step.run ?? "").join("\n");

  it("triggers only on workflow_dispatch and a weekly schedule, never on push, PR, or workflow_call", () => {
    expect(Object.keys(parsed.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    for (const forbidden of ["push", "pull_request", "pull_request_target", "workflow_call", "workflow_run"]) {
      expect(parsed.on, `live-preflight.yml must never trigger on ${forbidden}`).not.toHaveProperty(forbidden);
    }
    expect(parsed.on.schedule).toEqual([{ cron: "0 6 * * 1" }]);
    expect(parsed.permissions).toEqual({});
    expect(raw).toMatch(/concurrency:\n\s+group: sandcastle-live-preflight\n\s+cancel-in-progress: false/);
  });

  it("keeps the manual dispatch inputs required, with confirmation demanded whenever the event is not schedule", () => {
    const dispatch = parsed.on.workflow_dispatch as { readonly inputs: Record<string, { readonly required?: boolean }> };
    expect(dispatch.inputs.confirm?.required).toBe(true);
    expect(dispatch.inputs.provider?.required).toBe(true);
    expect(dispatch.inputs.check?.required).toBe(true);

    const guard = parsed.jobs["verify-guard"];
    expect(guard).toBeDefined();
    expect(guard?.permissions).toEqual({});
    expect(guard?.environment).toBeUndefined();
    expect(collectSecretsReferenced(guard)).toEqual([]);
    expect(raw).toContain("github.ref_protected");
    expect(raw).toContain("github.event.repository.default_branch");

    const run = guardRun();
    // Only the two allowed events get past the guard.
    expect(run).toMatch(/workflow_dispatch\|schedule\)/);
    // The typed confirmation is checked on every path except the scheduled one.
    expect(run).toMatch(/if \[ "\$EVENT_NAME" != "schedule" \]; then[\s\S]*"\$CONFIRM" != "run live preflight"/);
    expect(run).toContain('RUNNER_DEBUG:-}" = "1"');
  });

  it("reads scheduled providers only from the repository variable and refuses unknown names", () => {
    const guard = parsed.jobs["verify-guard"];
    expect(guard?.steps?.[0]?.env?.SCHEDULED_PROVIDERS).toBe("${{ vars.SANDCASTLE_SCHEDULED_PREFLIGHT_PROVIDERS }}");
    const run = guardRun();
    expect(run).toContain("::notice");
    expect(run).toMatch(/Unknown provider/);
    // Scheduled runs pin the check mode to a real live probe.
    expect(run).toMatch(/CHECK=live/);
    for (const harness of HARNESS_IDS) {
      expect(guard?.outputs?.[harness], `verify-guard must expose a run flag for ${harness}`).toBeDefined();
    }
  });

  it("isolates each provider into its own single-provider environment with zero GitHub write credentials", () => {
    const expected: readonly [string, string, HarnessId][] = [
      ["preflight-claude", "sandcastle-claude", "claude-code"],
      ["preflight-codex", "sandcastle-codex", "codex"],
      ["preflight-antigravity", "sandcastle-antigravity", "antigravity"],
      ["preflight-opencode", "sandcastle-opencode", "opencode"],
    ];

    const providerJobIds = Object.keys(parsed.jobs).filter((id) => id !== "verify-guard");
    expect(providerJobIds.sort()).toEqual(expected.map(([jobId]) => jobId).sort());

    for (const [jobId, envName, harness] of expected) {
      const job = parsed.jobs[jobId];
      expect(job).toBeDefined();
      if (job === undefined) continue;
      expect(job.needs).toEqual(["verify-guard"]);
      expect(job.if).toBe(`needs.verify-guard.outputs.${harness} == 'true'`);
      expect(job.environment).toBe(envName);
      expect(job.permissions).toEqual({ contents: "read" });
      expect(appTokenStepsOf(job)).toEqual([]);

      const secrets = collectSecretsReferenced(job);
      expect(providersForSecrets(secrets)).toEqual([harness]);
      expect(secrets.every((s) => providerSecretSlotNames(harness).includes(s))).toBe(true);
    }
  });
});

describe("simulation CI workflow (.github/workflows/simulation-ci.yml)", () => {
  const { raw, parsed } = readWorkflow("simulation-ci.yml");

  it("runs with zero secrets, zero environments, read-only permissions, and covers every simulation scenario", () => {
    expect(parsed.permissions).toEqual({ contents: "read" });
    expect(parsed.on).not.toHaveProperty("pull_request_target");
    expect(collectSecretsReferenced(parsed)).toEqual([]);
    expect(raw).not.toContain("secrets.");
    expect(raw).not.toContain("create-github-app-token");

    for (const [jobId, job] of Object.entries(parsed.jobs)) {
      expect(job.permissions, `${jobId} must inherit contents:read only`).toBeUndefined();
      expect(job.environment, `${jobId} must not target any deployment environment`).toBeUndefined();
    }

    for (const scenario of PREFLIGHT_SCENARIOS) {
      expect(raw, `simulation-ci.yml must include preflight scenario "${scenario}"`).toContain(scenario);
    }
    for (const scenario of IMPLEMENT_SCENARIOS) {
      expect(raw, `simulation-ci.yml must include delivery scenario "${scenario}"`).toContain(scenario);
    }
  });
});
