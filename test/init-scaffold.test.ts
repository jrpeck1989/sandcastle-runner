import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import { parseDockerfileInstructions } from "../src/core/harness-binaries.ts";
import {
  buildInitScaffold,
  DEFAULT_CONFIG_PATH,
  DEFAULT_DOCKERFILE_PATH,
  DEFAULT_WORKFLOW_PATH,
  PLACEHOLDER_RELEASE_SHA,
} from "../src/core/init-scaffold.ts";

describe("buildInitScaffold", () => {
  it("generates a minimal schema-valid config and commit-SHA-pinned caller workflow with defaults", () => {
    const result = buildInitScaffold({ checkCommand: "pytest" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const configFile = result.files.find((f) => f.kind === "config");
    const workflowFile = result.files.find((f) => f.kind === "workflow");
    expect(configFile?.path).toBe(DEFAULT_CONFIG_PATH);
    expect(workflowFile?.path).toBe(DEFAULT_WORKFLOW_PATH);
    expect(result.files.find((f) => f.kind === "dockerfile")).toBeUndefined();

    // Language-agnostic: never scaffolds package.json or tsconfig.json
    expect(result.files.every((f) => !f.path.endsWith("package.json") && !f.path.endsWith("tsconfig.json"))).toBe(true);

    // Config passes schema validation immediately
    const rawConfig: unknown = JSON.parse(configFile?.content ?? "");
    const validated = parseRunnerConfig(rawConfig);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.config.checks.command).toBe("pytest");
    expect(validated.config.tracker.type).toBe("github-issues");
    expect(validated.config.requireDistinctReviewer).toBe(true);
    expect(validated.config.prCopyMode).toBe("llm");
    expect(validated.config.roles["pr-writer"]?.modelId).toBe("claude-haiku-5-5");
    expect(validated.config.roles.implement.underlyingModel).not.toBe(validated.config.roles.review.underlyingModel);

    // Workflow parses as valid YAML, uses workflow_dispatch only, pins to 40-hex SHA, and never uses secrets: inherit
    const parsedWorkflow = parseYaml(workflowFile?.content ?? "") as {
      on: Record<string, unknown>;
      permissions: Record<string, string>;
      jobs: Record<string, { uses?: string; permissions?: Record<string, string>; secrets?: unknown; with?: Record<string, unknown> }>;
    };
    expect(Object.keys(parsedWorkflow.on)).toEqual(["workflow_dispatch"]);
    expect(parsedWorkflow.permissions).toEqual({});
    const job = Object.values(parsedWorkflow.jobs)[0];
    expect(job?.permissions).toEqual({ contents: "read" });
    expect(job?.uses).toMatch(new RegExp(`@${PLACEHOLDER_RELEASE_SHA}$`));
    expect(job?.secrets).not.toBe("inherit");
    expect(job?.secrets).toMatchObject({
      SANDCASTLE_CLAUDE_API_KEY: "${{ secrets.SANDCASTLE_CLAUDE_API_KEY }}",
    });
    expect(job?.with?.["config-path"]).toBe(DEFAULT_CONFIG_PATH);
    expect(job?.with?.["review-app"]).toBe("");
    expect(workflowFile?.content).toContain("REPLACE WITH RELEASE COMMIT SHA");
    expect(result.notes.some((note) => note.includes("review-app"))).toBe(true);
  });

  it("tailors config and workflow secrets to Linear tracker, mixed harnesses, and an explicit pinned release SHA", () => {
    const releaseSha = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
    const result = buildInitScaffold({
      tracker: "linear",
      teamKey: "ENG",
      implementHarness: "opencode",
      reviewHarness: "codex",
      checkCommand: "go test ./...",
      runtime: "podman",
      runnerRepo: "example-org/sandcastle-runner",
      runnerRef: releaseSha,
      reviewApp: "my-review-app",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const configFile = result.files.find((f) => f.kind === "config");
    const validated = parseRunnerConfig(JSON.parse(configFile?.content ?? ""));
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.config.tracker.type).toBe("linear");
    expect(validated.config.tracker.teamKey).toBe("ENG");
    expect(validated.config.roles.implement.harness).toBe("opencode");
    expect(validated.config.roles.fix.harness).toBe("opencode");
    expect(validated.config.roles.review.harness).toBe("codex");
    expect(validated.config.container.runtime).toBe("podman");

    const workflowFile = result.files.find((f) => f.kind === "workflow");
    const parsedWorkflow = parseYaml(workflowFile?.content ?? "") as {
      jobs: Record<string, { uses?: string; with?: Record<string, unknown>; secrets?: Record<string, string> }>;
    };
    const job = Object.values(parsedWorkflow.jobs)[0];
    expect(job?.uses).toBe(`example-org/sandcastle-runner/.github/workflows/delivery.yml@${releaseSha}`);
    expect(job?.with?.["review-app"]).toBe("my-review-app");
    expect(result.notes.some((note) => note.includes("review-app"))).toBe(false);
    expect(job?.secrets).toMatchObject({
      LINEAR_API_KEY: "${{ secrets.LINEAR_API_KEY }}",
      SANDCASTLE_OPENROUTER_API_KEY: "${{ secrets.SANDCASTLE_OPENROUTER_API_KEY }}",
      SANDCASTLE_CODEX_API_KEY: "${{ secrets.SANDCASTLE_CODEX_API_KEY }}",
    });
    expect(workflowFile?.content).not.toContain("REPLACE WITH RELEASE COMMIT SHA");
  });

  it("selects a distinct default reviewer automatically when implementHarness has a single default preset", () => {
    const result = buildInitScaffold({
      implementHarness: "antigravity",
      checkCommand: "terraform validate",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const configFile = result.files.find((f) => f.kind === "config");
    const validated = parseRunnerConfig(JSON.parse(configFile?.content ?? ""));
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.config.roles.implement.harness).toBe("antigravity");
    expect(validated.config.roles.review.harness).toBe("claude-code");
    expect(validated.config.roles.implement.underlyingModel).not.toBe(validated.config.roles.review.underlyingModel);
  });

  it("scaffolds an optional non-root Dockerfile referencing harness-binaries when requested", () => {
    const result = buildInitScaffold({
      tracker: "local-markdown",
      ticketsDir: "docs/tickets",
      includeDockerfile: true,
      baseImage: "python:3.12-slim",
      checkCommand: "pytest",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // local-markdown defaults to omitting the GitHub Actions workflow unless explicitly requested
    expect(result.files.find((f) => f.kind === "workflow")).toBeUndefined();
    const dockerfile = result.files.find((f) => f.kind === "dockerfile");
    expect(dockerfile?.path).toBe(DEFAULT_DOCKERFILE_PATH);
    const instructions = parseDockerfileInstructions(dockerfile?.content ?? "");
    expect(instructions.some((i) => i.keyword === "FROM" && i.args.includes("AS harness-binaries"))).toBe(true);
    expect(instructions.some((i) => i.keyword === "FROM" && i.args.includes("python:3.12-slim"))).toBe(true);
    expect(instructions.some((i) => i.keyword === "COPY" && i.args.includes("--from=harness-binaries /usr/local/ /usr/local/"))).toBe(true);
    expect(instructions.some((i) => i.keyword === "USER" && !i.args.includes("root") && i.args !== "0")).toBe(true);
    expect(instructions.some((i) => i.keyword === "ENTRYPOINT" && i.args.includes("sleep"))).toBe(true);
    expect(dockerfile?.content).toContain("chmod -R a+rwX /home/agent\n");
  });

  it("refuses forbidden .factory/ config paths, invalid release SHAs, path traversal, and non-distinct single-preset pairs", () => {
    const forbidden = buildInitScaffold({ configPath: ".factory/sandcastle-runner.config.json" });
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) expect(forbidden.errors.some((e) => e.includes(".factory"))).toBe(true);

    const badSha = buildInitScaffold({ runnerRef: "main" });
    expect(badSha.ok).toBe(false);
    if (!badSha.ok) expect(badSha.errors.some((e) => e.includes("40-character"))).toBe(true);

    const traversal = buildInitScaffold({ workflowPath: "../escape.yml" });
    expect(traversal.ok).toBe(false);

    const sameSinglePreset = buildInitScaffold({ implementHarness: "antigravity", reviewHarness: "antigravity" });
    expect(sameSinglePreset.ok).toBe(false);
    if (!sameSinglePreset.ok) expect(sameSinglePreset.errors.some((e) => e.includes("distinct"))).toBe(true);

    const badReviewApp = buildInitScaffold({ reviewApp: "not valid slug" });
    expect(badReviewApp.ok).toBe(false);
    if (!badReviewApp.ok) expect(badReviewApp.errors.some((e) => e.includes("Review App"))).toBe(true);

    const uppercaseReviewApp = buildInitScaffold({ reviewApp: "My-Review-App" });
    expect(uppercaseReviewApp.ok).toBe(false);
    if (!uppercaseReviewApp.ok) expect(uppercaseReviewApp.errors.some((e) => e.includes("lowercase"))).toBe(true);
  });
});
