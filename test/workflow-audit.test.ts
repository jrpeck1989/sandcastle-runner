import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildInitScaffold } from "../src/core/init-scaffold.ts";
import { auditWorkflowFile, auditWorkflows } from "../src/core/workflow-audit.ts";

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
