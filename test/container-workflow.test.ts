import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  CONVENIENCE_IMAGE_VARIANTS,
  DEFAULT_IMAGE_MANIFEST_PATH,
  HARNESS_BINARY_NAMES,
} from "../src/core/harness-binaries.ts";

const root = new URL("../", import.meta.url);
const fileExists = (relativePath: string): boolean => existsSync(new URL(relativePath, root));
const read = (relativePath: string): string => readFileSync(new URL(relativePath, root), "utf8");

interface WorkflowStep {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  name?: string;
  if?: string;
  needs?: string | string[];
  "runs-on"?: string;
  "timeout-minutes"?: number;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  strategy?: {
    matrix?: Record<string, unknown>;
  };
  uses?: string;
  steps?: WorkflowStep[];
}

interface Workflow {
  name: string;
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
}

describe("container images GitHub Actions workflow", () => {
  const workflowPath = ".github/workflows/container-images.yml";

  it("exists, uses least-privilege top-level permissions, and forbids unsafe triggers", () => {
    expect(fileExists(workflowPath)).toBe(true);
    const wf = parse(read(workflowPath)) as Workflow;

    expect(wf.permissions).toEqual({ contents: "read" });
    expect(wf.on).toHaveProperty("pull_request");
    expect(wf.on).toHaveProperty("push");
    expect(wf.on).toHaveProperty("workflow_dispatch");
    expect(wf.on).not.toHaveProperty("pull_request_target");
    expect(wf.on).not.toHaveProperty("workflow_run");
  });

  it("pins every GitHub Action to a full 40-hex commit SHA and disables checkout credential persistence", () => {
    const wf = parse(read(workflowPath)) as Workflow;
    const jobs = Object.values(wf.jobs);
    const steps = jobs.flatMap((job) => job.steps ?? []);
    const refs = [...jobs.map((job) => job.uses), ...steps.map((step) => step.uses)].filter(
      (ref): ref is string => ref !== undefined,
    );

    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
    }
    for (const step of steps.filter((s) => s.uses?.startsWith("actions/checkout@"))) {
      expect(step.with?.["persist-credentials"]).toBe(false);
    }
  });

  it("bounds every job timeout and targets ubuntu Linux runners without hardcoded org slugs", () => {
    const raw = read(workflowPath);
    const wf = parse(raw) as Workflow;

    for (const job of Object.values(wf.jobs)) {
      expect(job["timeout-minutes"]).toBeGreaterThan(0);
      expect(job["timeout-minutes"]).toBeLessThanOrEqual(45);
      expect(job["runs-on"]).toMatch(/^ubuntu-/);
    }

    expect(raw).not.toMatch(/ghcr\.io\/[a-z0-9][a-z0-9._-]*\//i);
  });

  it("runs PR dry-run multi-arch validation with zero write permissions and zero registry login", () => {
    const wf = parse(read(workflowPath)) as Workflow;
    const dryRun = wf.jobs["validate-pr"];

    expect(dryRun).toBeDefined();
    expect(dryRun?.permissions).toBeUndefined();
    expect(dryRun?.if).toContain("pull_request");

    const steps = dryRun?.steps ?? [];
    expect(steps.some((s) => s.uses?.startsWith("docker/login-action@"))).toBe(false);

    const buildSteps = steps.filter((s) => s.uses?.startsWith("docker/build-push-action@"));
    expect(buildSteps.length).toBe(1 + CONVENIENCE_IMAGE_VARIANTS.length);

    for (const step of buildSteps) {
      expect(step.with?.push).toBe(false);
      expect(step.with?.platforms).toBe("linux/amd64,linux/arm64");
    }

    const builtFiles = buildSteps.map((s) => s.with?.file);
    expect(builtFiles).toContain("docker/harness-binaries/Dockerfile");
    for (const variant of CONVENIENCE_IMAGE_VARIANTS) {
      expect(builtFiles).toContain(`docker/${variant}/Dockerfile`);
    }
  });

  it("publishes multi-arch harness-binaries first, exports its digest, and layers convenience images on that digest", () => {
    const wf = parse(read(workflowPath)) as Workflow;
    const pubBase = wf.jobs["publish-harness-binaries"];
    const pubConv = wf.jobs["publish-convenience"];

    expect(pubBase).toBeDefined();
    expect(pubConv).toBeDefined();

    // Neither publish job may ever execute on pull_request events.
    expect(pubBase?.if).not.toContain("pull_request");
    expect(pubBase?.if).toContain("github.event_name == 'push'");
    expect(pubBase?.permissions).toEqual({ contents: "read", packages: "write" });
    expect(pubConv?.permissions).toEqual({ contents: "read", packages: "write" });

    expect(pubBase?.outputs?.digest).toBeTruthy();
    expect(pubBase?.outputs?.image_ref).toBeTruthy();

    const baseBuild = pubBase?.steps?.find((s) => s.uses?.startsWith("docker/build-push-action@"));
    expect(baseBuild?.with?.platforms).toBe("linux/amd64,linux/arm64");
    expect(baseBuild?.with?.push).toBe(true);
    expect(baseBuild?.with?.file).toBe("docker/harness-binaries/Dockerfile");

    const needs = Array.isArray(pubConv?.needs) ? pubConv.needs : [pubConv?.needs];
    expect(needs).toContain("publish-harness-binaries");
    expect(pubConv?.strategy?.matrix?.variant).toEqual([...CONVENIENCE_IMAGE_VARIANTS]);

    const convBuild = pubConv?.steps?.find((s) => s.uses?.startsWith("docker/build-push-action@"));
    expect(convBuild?.with?.platforms).toBe("linux/amd64,linux/arm64");
    expect(convBuild?.with?.push).toBe(true);
    const buildArgs = convBuild?.with?.["build-args"];
    expect(typeof buildArgs).toBe("string");
    expect(buildArgs).toContain("HARNESS_BINARIES_IMAGE=");
    expect(buildArgs).toContain("needs.publish-harness-binaries.outputs.image_ref");
  });
});

describe("container images usage documentation", () => {
  const docsPath = "docs/container-images.md";

  it("documents polyglot COPY --from adoption, convenience images, UID/GID handling, and CA certificates", () => {
    expect(fileExists(docsPath)).toBe(true);
    const doc = read(docsPath);

    expect(doc).toContain("COPY --from=");
    expect(doc).toContain("/usr/local/ /usr/local/");
    expect(doc).toContain(DEFAULT_IMAGE_MANIFEST_PATH);
    for (const binary of HARNESS_BINARY_NAMES) {
      expect(doc).toContain(binary);
    }
    for (const variant of CONVENIENCE_IMAGE_VARIANTS) {
      expect(doc).toContain(variant);
    }
    expect(doc).toContain("AGENT_UID");
    expect(doc).toContain("AGENT_GID");
    expect(doc).toContain("Podman");
    expect(doc).toContain("ca-certificates");
    expect(doc).toContain("eMudhra");
  });
});
