import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import { buildInitScaffold } from "../src/core/init-scaffold.ts";
import { DEFAULT_BRANCH_PREFIX } from "../src/core/pull-evidence.ts";
import { auditWorkflowFile, auditWorkflows, DEFAULT_AUDIT_BRANCH_PREFIX, type WorkflowAuditOptions } from "../src/core/workflow-audit.ts";

describe("workflow safety audit", () => {
  it("passes cleanly on read-only PR + default-branch push CI workflows and tag-only release workflows", () => {
    const ciWorkflow = {
      path: ".github/workflows/ci.yml",
      content: [
        "name: CI",
        "on:",
        "  pull_request:",
        "  push:",
        "    branches: [main]",
        "permissions:",
        "  contents: read",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
        "      - run: npm test",
      ].join("\n"),
    };

    const tagReleaseWorkflow = {
      path: ".github/workflows/release.yml",
      content: [
        "name: Release",
        "on:",
        "  push:",
        "    tags: ['v*']",
        "permissions:",
        "  contents: write",
        "jobs:",
        "  publish:",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      - run: npm publish",
        "        env:",
        "          NPM_TOKEN: ${{ secrets.NPM_TOKEN }}",
      ].join("\n"),
    };

    const findings = auditWorkflows([ciWorkflow, tagReleaseWorkflow], { defaultBranch: "main" });
    expect(findings.filter((f) => f.status === "fail")).toEqual([]);
    expect(findings.filter((f) => f.status === "warn")).toEqual([]);
    expect(findings.some((f) => f.code === "DOCTOR_WORKFLOWS_OK" && f.status === "pass")).toBe(true);
  });

  it("passes cleanly on this repository's own CI and container-images workflows (respecting job-level if guards)", () => {
    const root = new URL("../", import.meta.url);
    const ci = readFileSync(new URL(".github/workflows/ci.yml", root), "utf8");
    const containers = readFileSync(new URL(".github/workflows/container-images.yml", root), "utf8");

    const findings = auditWorkflows(
      [
        { path: ".github/workflows/ci.yml", content: ci },
        { path: ".github/workflows/container-images.yml", content: containers },
      ],
      { defaultBranch: "main" },
    );
    expect(findings.filter((f) => f.status === "fail")).toEqual([]);
    expect(findings.filter((f) => f.status === "warn")).toEqual([]);
  });

  it("flags blanket secrets: inherit as a blocking failure", () => {
    const workflow = {
      path: ".github/workflows/delivery.yml",
      content: [
        "name: Delivery",
        "on: workflow_dispatch",
        "jobs:",
        "  deliver:",
        "    uses: org/sandcastle-runner/.github/workflows/delivery.yml@a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
        "    secrets: inherit",
      ].join("\n"),
    };

    const findings = auditWorkflowFile(workflow);
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "fail",
          code: "DOCTOR_WORKFLOW_SECRETS_INHERIT",
          location: ".github/workflows/delivery.yml",
        }),
      ]),
    );
  });

  it("flags unsafe branch-push triggers that deploy unreviewed branches or expose secrets", () => {
    const deployOnAnyPush = {
      path: ".github/workflows/deploy.yml",
      content: [
        "name: Deploy",
        "on: push",
        "jobs:",
        "  deploy:",
        "    runs-on: ubuntu-24.04",
        "    environment: staging",
        "    steps:",
        "      - uses: aws-actions/configure-aws-credentials@0123456789abcdef0123456789abcdef01234567",
        "      - run: terraform apply -auto-approve",
      ].join("\n"),
    };

    const secretOnFeaturePush = {
      path: ".github/workflows/feature-push.yml",
      content: [
        "name: Feature Push",
        "on:",
        "  push:",
        "    branches: ['**']",
        "jobs:",
        "  notify:",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      - run: ./notify.sh",
        "        env:",
        "          WEBHOOK_SECRET: ${{ secrets.WEBHOOK_SECRET }}",
      ].join("\n"),
    };

    const findings1 = auditWorkflowFile(deployOnAnyPush, { defaultBranch: "main" });
    expect(findings1.some((f) => f.status === "fail" && f.code === "DOCTOR_WORKFLOW_UNSAFE_PUSH")).toBe(true);

    const findings2 = auditWorkflowFile(secretOnFeaturePush, { defaultBranch: "main" });
    expect(findings2.some((f) => f.status === "fail" && f.code === "DOCTOR_WORKFLOW_UNSAFE_PUSH")).toBe(true);
  });

  it("warns on broad read-only push triggers without secrets or deployment actions", () => {
    const broadReadOnly = {
      path: ".github/workflows/lint.yml",
      content: [
        "name: Lint",
        "on: push",
        "permissions:",
        "  contents: read",
        "jobs:",
        "  lint:",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      - run: npm run lint",
      ].join("\n"),
    };

    const findings = auditWorkflowFile(broadReadOnly, { defaultBranch: "main" });
    expect(findings.filter((f) => f.status === "fail")).toEqual([]);
    expect(findings.some((f) => f.status === "warn" && f.code === "DOCTOR_WORKFLOW_BROAD_PUSH")).toBe(true);
  });

  it("flags unsafe pull_request_target workflows and same-repo pull_request workflows exposing secrets or OIDC", () => {
    const unsafePrTarget = {
      path: ".github/workflows/pr-target.yml",
      content: [
        "name: PR Target",
        "on: pull_request_target",
        "jobs:",
        "  review:",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
        "        with:",
        "          ref: ${{ github.event.pull_request.head.sha }}",
        "      - run: ./scripts/check.sh",
        "        env:",
        "          API_TOKEN: ${{ secrets.API_TOKEN }}",
      ].join("\n"),
    };

    const unsafeSameRepoPr = {
      path: ".github/workflows/pr-preview.yml",
      content: [
        "name: PR Preview",
        "on: [pull_request]",
        "permissions:",
        "  contents: read",
        "  id-token: write",
        "jobs:",
        "  preview:",
        "    runs-on: ubuntu-24.04",
        "    steps:",
        "      - run: echo deploying",
        "        env:",
        "          CLOUD_KEY: ${{ secrets.CLOUD_KEY }}",
      ].join("\n"),
    };

    const prTargetFindings = auditWorkflowFile(unsafePrTarget);
    expect(prTargetFindings.some((f) => f.status === "fail" && f.code === "DOCTOR_WORKFLOW_UNSAFE_PR_TARGET")).toBe(true);

    const prFindings = auditWorkflowFile(unsafeSameRepoPr);
    expect(prFindings.some((f) => f.status === "fail" && f.code === "DOCTOR_WORKFLOW_UNSAFE_PR_SECRETS")).toBe(true);
  });

  it("flags unparseable workflow YAML and warns on unpinned or placeholder sandcastle-runner refs", () => {
    const broken = auditWorkflowFile({
      path: ".github/workflows/broken.yml",
      content: "on: [push\n  bad: ::::",
    });
    expect(broken.some((f) => f.status === "fail" && f.code === "DOCTOR_WORKFLOW_PARSE_ERROR")).toBe(true);

    const unpinned = auditWorkflowFile({
      path: ".github/workflows/sandcastle-delivery.yml",
      content: [
        "name: Delivery",
        "on: workflow_dispatch",
        "permissions: {}",
        "jobs:",
        "  deliver:",
        "    uses: jrpeck1989/sandcastle-runner/.github/workflows/delivery.yml@main",
        "    secrets:",
        "      SANDCASTLE_CLAUDE_API_KEY: ${{ secrets.SANDCASTLE_CLAUDE_API_KEY }}",
      ].join("\n"),
    });
    expect(unpinned.filter((f) => f.status === "fail")).toEqual([]);
    expect(unpinned.some((f) => f.status === "warn" && f.code === "DOCTOR_WORKFLOW_UNPINNED_REF")).toBe(true);

    const scaffold = buildInitScaffold({ checkCommand: "npm run check" });
    expect(scaffold.ok).toBe(true);
    if (!scaffold.ok) return;
    const generatedWorkflow = scaffold.files.find((f) => f.kind === "workflow");
    expect(generatedWorkflow).toBeDefined();
    if (generatedWorkflow === undefined) return;
    const scaffoldFindings = auditWorkflowFile({ path: generatedWorkflow.path, content: generatedWorkflow.content });
    expect(scaffoldFindings.filter((f) => f.status === "fail")).toEqual([]);
    expect(scaffoldFindings.some((f) => f.status === "warn" && f.code === "DOCTOR_WORKFLOW_PLACEHOLDER_SHA")).toBe(true);
  });
});

type Yaml = Record<string, unknown>;

/** The statuses and codes that the `pull_request` rules report for a workflow. */
const auditPullRequest = (workflow: Yaml, options: WorkflowAuditOptions = {}): string[] =>
  auditWorkflowFile({ path: ".github/workflows/pr.yml", content: stringifyYaml(workflow) }, options).map(
    (finding) => `${finding.status} ${finding.code}`,
  );

const UNSAFE = ["fail DOCTOR_WORKFLOW_UNSAFE_PR_SECRETS"];
const GUARDED = ["warn DOCTOR_WORKFLOW_GUARDED_PR_SECRETS"];

describe("workflow that dispatches after a merge", () => {
  const dispatchStep: Yaml = {
    run: 'gh workflow run delivery.yml --ref "$DEFAULT_BRANCH"',
    env: { GH_TOKEN: "${{ github.token }}", DEFAULT_BRANCH: "${{ github.event.repository.default_branch }}" },
  };
  const mergedJob = (overrides: Yaml = {}): Yaml => ({
    if: "github.event.pull_request.merged == true",
    "runs-on": "ubuntu-24.04",
    permissions: { actions: "write" },
    steps: [dispatchStep],
    ...overrides,
  });
  const closedWorkflow = (job: Yaml, overrides: Yaml = {}): Yaml => ({
    on: { pull_request: { types: ["closed"] } },
    permissions: {},
    jobs: { start: job },
    ...overrides,
  });

  it.each(["github-issues", "linear"] as const)("passes the runner's own generated workflows for %s with zero failures", (tracker) => {
    const scaffold = buildInitScaffold({
      tracker,
      drainAfterMerge: true,
      checkCommand: "npm test",
      reviewApp: "my-review-app",
      runnerRef: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
    });
    if (!scaffold.ok) throw new Error(scaffold.errors.join("; "));
    const workflows = scaffold.files.filter((file) => file.kind === "workflow");
    expect(workflows.map((file) => file.path)).toContain(".github/workflows/drain-after-merge.yml");
    expect(auditWorkflows(workflows).map((finding) => `${finding.status} ${finding.code}`)).toEqual(["pass DOCTOR_WORKFLOWS_OK"]);
  });

  it.each([
    "github.event.pull_request.merged",
    "github.event.pull_request.merged == true",
    "${{ github.event.pull_request.merged == true }}",
    "(github.event.pull_request.merged)",
    "${{ ((github.event.pull_request.merged == true) && github.actor != 'a || b') }}",
    "github.event.pull_request.merged && (github.base_ref == 'main' || github.base_ref == 'next')",
    "github.base_ref == 'main' && (github.actor != 'x' && github.event.pull_request.merged)",
  ])("accepts the condition %s", (condition) => {
    expect(auditPullRequest(closedWorkflow(mergedJob({ if: condition })))).toEqual([]);
  });

  it.each([
    undefined,
    "github.base_ref == 'main'",
    "github.event.pull_request.merged == true || true",
    "${{ github.event.pull_request.merged || github.actor == 'x' }}",
    "github.base_ref == 'main' && github.event.pull_request.merged || true",
    "(github.event.pull_request.merged || true) && github.base_ref == 'main'",
    "(github.event.pull_request.merged && github.actor != '(') || (true || github.actor == ')')",
    "(github.event.pull_request.merged && github.actor != '(') == (false || github.actor == ')')",
    "github.event.pull_request.merged == false",
    "github.event.pull_request.merged != true",
    "!github.event.pull_request.merged",
    "!(github.event.pull_request.merged && github.base_ref == 'main')",
    "github.actor != 'github.event.pull_request.merged'",
    "contains(github.event.pull_request.merged && 'a', 'b')",
    // GitHub reads each of these as a non-empty string, which is always true.
    "${{ github.event.pull_request.merged }} && true",
    "${{ github.event.pull_request.merged }} && ${{ github.base_ref == 'main' }}",
    "${{ github.event.pull_request.merged }}\n",
  ])("still fails for the condition %s", (condition) => {
    expect(auditPullRequest(closedWorkflow(mergedJob({ if: condition })))).toEqual(UNSAFE);
  });

  it.each([
    ["opened", { pull_request: { types: ["opened"] } }],
    ["closed and opened", { pull_request: { types: ["closed", "opened"] } }],
    ["no types", { pull_request: null }],
    ["empty types", { pull_request: { types: [] } }],
    ["a trigger list", ["pull_request"]],
  ])("still fails when the trigger is not limited to closed: %s", (_name, on) => {
    expect(auditPullRequest(closedWorkflow(mergedJob(), { on }))).toEqual(UNSAFE);
  });

  it.each<[string, Yaml, Yaml?]>([
    ["checks out code", { steps: [{ uses: "actions/checkout@v4" }, dispatchStep] }],
    ["clones code in a script", { steps: [{ run: "gh repo clone example/repo" }] }],
    ["fetches code in a script", { steps: [{ run: "git init && git fetch origin main" }] }],
    ["clones code across a line continuation", { steps: [{ run: "git \\\n  clone https://example.com/repo.git" }] }],
    ["clones code across a CRLF line continuation", { steps: [{ run: "git \\\r\n  clone https://example.com/repo.git" }] }],
    ["deploys across a line continuation", { steps: [{ run: "terraform \\\n  apply" }] }],
    ["runs a local action", { steps: [{ uses: "./.github/actions/start" }] }],
    ["calls a reusable workflow", { steps: undefined, uses: "example/repo/.github/workflows/start.yml@v1" }],
    ["uses a secret", { steps: [{ ...dispatchStep, env: { GH_TOKEN: "${{ secrets.PAT }}" } }] }],
    ["uses a secret with a fallback", { env: { GH_TOKEN: "${{ secrets.PAT || secrets.GITHUB_TOKEN }}" } }],
    ["uses every secret", { env: { ALL: "${{ toJSON(secrets) }}" } }],
    ["gets a secret from the workflow env", {}, { env: { PAT: "${{ secrets.PAT }}" } }],
    ["uses a cloud action", { steps: [{ uses: "aws-actions/configure-aws-credentials@v4" }] }],
    ["runs a deploy command", { steps: [{ run: "terraform apply -auto-approve" }] }],
    ["has a deployment environment", { environment: "production" }],
    ["has a named deployment environment", { environment: { name: "production" } }],
    ["has a numeric deployment environment", { environment: 123 }],
    ["has a numeric named deployment environment", { environment: { name: 123 } }],
    ["reads a secret in its condition", { if: "github.event.pull_request.merged && secrets.PAT != ''" }],
    ["reads a secret in a step condition", { steps: [{ ...dispatchStep, if: "startsWith(secrets.ADMIN_TOKEN, 'ghp_')" }] }],
    ["hides a secret behind quoted braces", { env: { BODY: `\${{ format('{{"token":"{0}"}}', secrets.PAT) }}` } }],
    ["inherits more permissions", { permissions: undefined }, { permissions: { contents: "read", actions: "write" } }],
    ["inherits every permission", { permissions: undefined }, { permissions: "write-all" }],
    ["can write contents", { permissions: { actions: "write", contents: "write" } }],
    ["can write pull requests", { permissions: { actions: "write", "pull-requests": "write" } }],
    ["can write everything", { permissions: "write-all" }],
    ["starts the pull request's branch", { steps: [{ run: 'gh workflow run x.yml --ref "$REF"' }], env: { REF: "${{ github.head_ref }}" } }],
  ])("still fails when a merged-only job %s", (_name, job, workflow) => {
    expect(auditPullRequest(closedWorkflow(mergedJob(job), workflow))).toEqual(UNSAFE);
  });

  it("accepts actions: write inherited from the workflow", () => {
    const workflow = closedWorkflow(mergedJob({ permissions: undefined }), { permissions: { actions: "write" } });
    expect(auditPullRequest(workflow)).toEqual([]);
  });

  it("accepts GITHUB_TOKEN from the secrets context", () => {
    const job = mergedJob({ env: { GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}" } });
    expect(auditPullRequest(closedWorkflow(job))).toEqual([]);
  });

  it("still fails when one of several risky jobs has no merge condition, and names only that job", () => {
    const workflow = closedWorkflow(mergedJob(), { jobs: { start: mergedJob(), other: mergedJob({ if: undefined }) } });
    const findings = auditWorkflowFile({ path: "pr.yml", content: stringifyYaml(workflow) });
    expect(findings).toMatchObject([{ status: "fail", code: "DOCTOR_WORKFLOW_UNSAFE_PR_SECRETS" }]);
    expect(findings[0]?.message).toContain("other (");
    expect(findings[0]?.message).not.toContain("start (");
  });
});

describe("pull_request workflow that skips the runner's branches", () => {
  const previewJob = (condition?: string): Yaml => ({
    ...(condition === undefined ? {} : { if: condition }),
    "runs-on": "ubuntu-24.04",
    steps: [{ run: "./preview.sh", env: { TOKEN: "${{ secrets.PREVIEW_TOKEN }}" } }],
  });
  const previewWorkflow = (jobs: Yaml): Yaml => ({ on: { pull_request: null }, permissions: { contents: "read" }, jobs });
  const auditCondition = (condition: string | undefined, options?: WorkflowAuditOptions): string[] =>
    auditPullRequest(previewWorkflow({ preview: previewJob(condition) }), options);

  it.each([
    "!startsWith(github.head_ref, 'factory/')",
    "${{ !startsWith(github.head_ref, 'factory/') }}",
    "(!startsWith( github.head_ref , 'factory/' ))",
    "!(startsWith(github.head_ref, 'factory/'))",
    "github.actor != 'x' && !startsWith(github.head_ref, 'factory/')",
    "${{ (github.actor == 'x' || github.actor == 'y') && !startsWith(github.head_ref, 'factory/') }}",
  ])("warns instead of failing for %s", (condition) => {
    expect(auditCondition(condition)).toEqual(GUARDED);
  });

  it("says that the warning depends on the App not holding workflows: write", () => {
    const content = stringifyYaml(previewWorkflow({ preview: previewJob("!startsWith(github.head_ref, 'factory/')") }));
    const findings = auditWorkflows([{ path: "pr.yml", content }]);
    expect(findings.map((finding) => finding.status)).toEqual(["warn", "pass"]);
    expect(findings[0]?.message).toMatch(/only if the delivery GitHub App does not hold `workflows: write`/);
    expect(findings[0]?.remediation).toContain("workflows: write");
  });

  it.each([
    undefined,
    "!startsWith(github.head_ref, 'factory/') || true",
    "${{ !startsWith(github.head_ref, 'factory/') || github.actor == 'x' }}",
    "(!startsWith(github.head_ref, 'factory/') || true) && github.actor != 'x'",
    "startsWith(github.head_ref, 'factory/')",
    "!startsWith(github.head_ref, 'factory/') == false",
    "!(startsWith(github.head_ref, 'factory/') && github.actor == 'x')",
    "!startsWith(github.base_ref, 'factory/')",
    // Expressions have no double-quoted strings.
    '!startsWith(github.head_ref, "factory/")',
    "(!startsWith(github.head_ref, 'factory/') && (github.actor == 'x')",
    "!startsWith(github.head_ref, 'other/')",
    "!startsWith(github.head_ref, 'factory/issue-1')",
    "${{ !startsWith(github.head_ref, 'factory/') }} && true",
    "github.event.pull_request.merged == true",
  ])("still fails for %s", (condition) => {
    expect(auditCondition(condition)).toEqual(UNSAFE);
  });

  it("checks the guard against a custom branch prefix", () => {
    const branchPrefix = "bots/runner-";
    expect(auditCondition("!startsWith(github.head_ref, 'bots/runner-')", { branchPrefix })).toEqual(GUARDED);
    expect(auditCondition("!startsWith(github.head_ref, 'bots/')", { branchPrefix })).toEqual(GUARDED);
    expect(auditCondition("!startsWith(github.head_ref, 'factory/')", { branchPrefix })).toEqual(UNSAFE);
    expect(auditCondition("!startsWith(github.head_ref, 'bots/runner-')")).toEqual(UNSAFE);
  });

  it("covers the runner's default branches with the default prefix", () => {
    expect(DEFAULT_BRANCH_PREFIX.startsWith(DEFAULT_AUDIT_BRANCH_PREFIX)).toBe(true);
  });

  it("needs the guard on every risky job, but not on harmless ones", () => {
    const guarded = previewJob("!startsWith(github.head_ref, 'factory/')");
    const harmless = { "runs-on": "ubuntu-24.04", steps: [{ run: "npm test" }] };
    expect(auditPullRequest(previewWorkflow({ guarded, harmless }))).toEqual(GUARDED);
    expect(auditPullRequest(previewWorkflow({ guarded, unguarded: previewJob() }))).toEqual(UNSAFE);
  });
});

describe("secret detection", () => {
  const job = (overrides: Yaml = {}): Yaml => ({ "runs-on": "ubuntu-24.04", steps: [{ run: "npm test" }], ...overrides });
  const workflow = (jobs: Yaml, overrides: Yaml = {}): Yaml => ({
    on: { pull_request: null },
    permissions: { contents: "read" },
    jobs,
    ...overrides,
  });
  const auditValue = (value: string): string[] => auditPullRequest(workflow({ test: job({ env: { VALUE: value } }) }));

  it.each([
    "${{ secrets.PAT }}",
    "${{ secrets['PAT'] }}",
    "${{ secrets . PAT }}",
    "${{ SECRETS.PAT }}",
    "${{ secrets.GITHUB_TOKEN_2 }}",
    "${{ secrets.PAT || secrets.GITHUB_TOKEN }}",
    "${{ secrets.GITHUB_TOKEN || secrets.PAT }}",
    "${{ secrets['PAT'] || secrets['GITHUB_TOKEN'] }}",
    "${{ secrets.GITHUB_TOKEN }} ${{ secrets.PAT }}",
    "${{ format('{0}', secrets.PAT) }}",
    "${{ format('it''s }} {0}', secrets.PAT) }}",
    `\${{ format('{{"token":"{0}"}}', secrets.PAT) }}`,
    "it's ${{ secrets.PAT }}",
    "${{ toJSON(secrets) }}",
    "${{ secrets.* }}",
    "${{ secrets[github.event.action] }}",
    "${{ secrets[format('{0}', 'PAT')] }}",
  ])("finds the secret in %s", (value) => {
    expect(auditValue(value)).toEqual(UNSAFE);
  });

  it.each([
    "${{ secrets.GITHUB_TOKEN }}",
    "${{ secrets['GITHUB_TOKEN'] }}",
    "${{ secrets.github_token }}",
    "${{ github.token }}",
    "secrets.PAT",
    "${{ github.actor }} reads secrets.PAT",
    "${{ format('secrets.PAT {0}', github.actor) }}",
    "${{ needs.scan.outputs.secrets }}",
    "${{ inputs.my-secrets }}",
  ])("finds no secret in %s", (value) => {
    expect(auditValue(value)).toEqual([]);
  });

  it.each<[string, Yaml]>([
    ["a job condition", { if: "startsWith(secrets.ADMIN_TOKEN, 'ghp_')" }],
    ["a wrapped job condition", { if: "${{ secrets.PAT != '' }}" }],
    ["a step condition", { steps: [{ if: "secrets.PAT != ''", run: "npm test" }] }],
  ])("finds a secret in %s", (_name, overrides) => {
    expect(auditPullRequest(workflow({ test: job(overrides) }))).toEqual(UNSAFE);
  });

  it("does not flag a condition that reads only GITHUB_TOKEN or mentions secrets in a string", () => {
    expect(auditPullRequest(workflow({ test: job({ if: "secrets.GITHUB_TOKEN != '' && github.actor != 'secrets.PAT'" }) }))).toEqual([]);
  });

  it("names every secret that a job reads", () => {
    const content = stringifyYaml(workflow({ test: job({ env: { A: "${{ secrets.B || secrets.A }}", C: "${{ toJSON(secrets) }}" } }) }));
    expect(auditWorkflowFile({ path: "pr.yml", content })[0]?.message).toContain("exposes secrets (A, B, all or computed names)");
  });

  it.each([
    ["env", { env: { DEPLOY_TOKEN: "${{ secrets.DEPLOY_TOKEN }}" } }],
    ["defaults", { defaults: { run: { shell: "bash -c '${{ secrets.DEPLOY_TOKEN }}' {0}" } } }],
  ])("counts a secret in the workflow's %s against every job, so one unguarded job fails", (_name, shared) => {
    const guard = { if: "!startsWith(github.head_ref, 'factory/')" };
    expect(auditPullRequest(workflow({ preview: job(guard), lint: job() }, shared))).toEqual(UNSAFE);
    expect(auditPullRequest(workflow({ preview: job(guard), lint: job(guard) }, shared))).toEqual(GUARDED);
  });

  it("applies to push and pull_request_target workflows too", () => {
    const env = { TOKEN: "${{ secrets.PAT || secrets.GITHUB_TOKEN }}" };
    expect(auditPullRequest(workflow({ test: job() }, { on: "push", env }))).toEqual(["fail DOCTOR_WORKFLOW_UNSAFE_PUSH"]);
    expect(auditPullRequest(workflow({ test: job() }, { on: "pull_request_target", env }))).toEqual([
      "fail DOCTOR_WORKFLOW_UNSAFE_PR_TARGET",
    ]);
  });
});
