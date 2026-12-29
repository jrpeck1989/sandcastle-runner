import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import { parseDockerfileInstructions } from "../src/core/harness-binaries.ts";
import { getDefaultRegistry } from "../src/core/harness-registry.ts";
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
    expect(workflowFile?.content).toContain("disables autoDrain");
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

  describe("with credentialMode", () => {
    const scaffold = (options: Parameters<typeof buildInitScaffold>[0]) => {
      const result = buildInitScaffold({ checkCommand: "make check", ...options });
      if (!result.ok) throw new Error(result.errors.join("\n"));
      const contentOf = (kind: string): string => result.files.find((file) => file.kind === kind)?.content ?? "";
      const config = JSON.parse(contentOf("config")) as { roles?: Record<string, unknown> };
      const workflow = parseYaml(contentOf("workflow")) as { jobs: { deliver: { secrets: Record<string, string> } } };
      const providerSecrets = Object.keys(workflow.jobs.deliver.secrets).filter((name) => /_API_KEY$|_TOKEN$/.test(name));
      return { config, providerSecrets };
    };

    it.each([
      ["claude-code", "subscription", "claude-opus", "claude-fable", "SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN"],
      ["claude-code", "api-key", "claude-opus", "claude-fable", "SANDCASTLE_CLAUDE_API_KEY"],
      ["codex", "subscription", "codex-sol", "codex-astra", "SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN"],
    ] as const)("sets every role of %s to %s and wires only that secret", (implementHarness, credentialMode, author, reviewer, secret) => {
      const { config, providerSecrets } = scaffold({ implementHarness, credentialMode });
      expect(config.roles).toEqual({
        implement: { preset: author, credentialMode },
        fix: { preset: author, credentialMode },
        review: { preset: reviewer, credentialMode },
      });
      expect(providerSecrets).toEqual([secret]);

      const validated = parseRunnerConfig(config);
      if (!validated.ok) throw new Error("the scaffolded roles must be valid");
      expect(validated.config.roles["pr-writer"]?.credentialMode).toBe(credentialMode);
    });

    it("wires one secret per provider when the author and reviewer use different harnesses", () => {
      const { providerSecrets } = scaffold({ implementHarness: "claude-code", reviewHarness: "codex", credentialMode: "subscription" });
      expect(providerSecrets).toEqual(["SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN", "SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN"]);
    });

    it("leaves credentialMode out of the config when it is not given", () => {
      expect(scaffold({}).config.roles).toBeUndefined();
      expect(JSON.stringify(scaffold({ implementHarness: "codex" }).config)).not.toContain("credentialMode");
    });

    it("wires only the subscription secret for Antigravity", () => {
      const { providerSecrets } = scaffold({
        implementHarness: "antigravity",
        reviewHarness: "claude-code",
        credentialMode: "subscription",
      });
      expect(providerSecrets).toEqual(["SANDCASTLE_ANTIGRAVITY_SUBSCRIPTION_TOKEN", "SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN"]);
    });

    it("covers a custom registry's PR writer on another harness", () => {
      const defaults = getDefaultRegistry();
      const writerOn = (preset: string) => ({
        ...defaults,
        defaultPrWriterPresets: { ...defaults.defaultPrWriterPresets, "claude-code": preset },
      });

      const { config, providerSecrets } = scaffold({ registry: writerOn("codex-luna"), credentialMode: "subscription" });
      expect(config.roles?.["pr-writer"]).toEqual({ preset: "codex-luna", credentialMode: "subscription" });
      expect(providerSecrets).toEqual(["SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN", "SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN"]);

      const withoutMode = scaffold({ registry: writerOn("codex-luna") });
      expect(withoutMode.config.roles).toBeUndefined();
      expect(withoutMode.providerSecrets).toEqual(["SANDCASTLE_CLAUDE_API_KEY", "SANDCASTLE_CODEX_API_KEY"]);

      expect(buildInitScaffold({ registry: writerOn("opencode-deepseek"), credentialMode: "subscription" })).toEqual({
        ok: false,
        errors: [
          'Harness "opencode" does not support credential mode "subscription". Supported: api-key. The registry assigns it to the pr-writer role.',
        ],
      });
    });

    it("picks the same PR writer as the config resolver when the registry maps none for the harness", () => {
      const registry = { ...getDefaultRegistry(), defaultPrWriterPresets: {} };
      const { config, providerSecrets } = scaffold({ registry, implementHarness: "codex", credentialMode: "subscription" });
      expect(config.roles).not.toHaveProperty("pr-writer");
      expect(providerSecrets).toEqual(["SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN"]);
    });

    it("refuses a mode that the author or the reviewer harness does not support, and unknown modes", () => {
      const unsupported = (harness: string): string =>
        `Harness "${harness}" does not support credential mode "subscription". Supported: api-key.`;
      expect(buildInitScaffold({ implementHarness: "opencode", credentialMode: "subscription" })).toEqual({
        ok: false,
        errors: [unsupported("opencode")],
      });
      expect(buildInitScaffold({ reviewHarness: "opencode", credentialMode: "subscription" })).toEqual({
        ok: false,
        errors: [unsupported("opencode")],
      });
      expect(buildInitScaffold({ credentialMode: "oauth" as "subscription" })).toEqual({
        ok: false,
        errors: ['Unsupported credential mode "oauth". Supported: subscription, api-key.'],
      });
    });
  });

  describe("with drainAfterMerge", () => {
    const scaffold = (options: Parameters<typeof buildInitScaffold>[0] = {}) =>
      buildInitScaffold({ checkCommand: "npm test", reviewApp: "my-review-app", drainAfterMerge: true, ...options });
    const workflowsOf = (result: ReturnType<typeof buildInitScaffold>) => {
      if (!result.ok) throw new Error(result.errors.join("; "));
      return result.files.filter((file) => file.kind === "workflow");
    };

    it("is off by default, and then sets up no draining at all", () => {
      const result = buildInitScaffold({ checkCommand: "npm test" });
      expect(workflowsOf(result).map((file) => file.path)).toEqual([DEFAULT_WORKFLOW_PATH]);
      expect(workflowsOf(result)[0]?.content).not.toContain("stack-drain");
      if (result.ok) expect(result.files[0]?.content).not.toContain("autoDrain");
    });

    it("turns draining on in the config and the delivery workflow", () => {
      const result = scaffold();
      if (!result.ok) throw new Error(result.errors.join("; "));
      const config = parseRunnerConfig(JSON.parse(result.files.find((file) => file.kind === "config")?.content ?? ""));
      expect(config).toMatchObject({ ok: true, config: { stack: { mode: "github-native", autoDrain: true } } });
      const delivery = parseYaml(workflowsOf(result)[0]?.content ?? "") as {
        on: Record<string, unknown>;
        concurrency: unknown;
        jobs: { deliver: { permissions: unknown; with: Record<string, unknown> } };
      };
      expect(Object.keys(delivery.on)).toEqual(["workflow_dispatch"]);
      expect(delivery.concurrency).toEqual({ group: "sandcastle-delivery", "cancel-in-progress": false });
      expect(delivery.jobs.deliver.with["stack-drain"]).toBe(true);
      expect(delivery.jobs.deliver.permissions).toEqual({ contents: "read" });
      expect(result.notes.some((note) => note.includes("Actions: Read and write"))).toBe(true);
      expect(result.notes.some((note) => note.includes("uses your model providers"))).toBe(true);
    });

    it("adds a trigger that can only start workflows, for merged runner pull requests of this repository", () => {
      const [, trigger] = workflowsOf(scaffold());
      expect(trigger?.path).toBe(".github/workflows/drain-after-merge.yml");
      const parsed = parseYaml(trigger?.content ?? "") as {
        on: unknown;
        permissions: unknown;
        concurrency: { group: string; "cancel-in-progress": boolean };
        jobs: Record<string, { if: string; permissions: unknown; steps: { uses?: string; run?: string; env?: Record<string, string> }[] }>;
      };
      expect(parsed.on).toEqual({ pull_request: { types: ["closed"] } });
      expect(parsed.permissions).toEqual({});
      expect(Object.keys(parsed.jobs)).toEqual(["start"]);
      const job = parsed.jobs.start;
      expect(job?.permissions).toEqual({ actions: "write" });
      for (const condition of [
        "github.event.pull_request.merged",
        "startsWith(github.head_ref, 'factory/issue-')",
        "github.event.pull_request.base.ref == github.event.repository.default_branch",
        "github.event.pull_request.head.repo.full_name == github.repository",
      ]) {
        expect(job?.if).toContain(condition);
        // Closing any other pull request must not cancel a drain that is waiting to start.
        expect(parsed.concurrency.group).toContain(condition);
      }
      expect(parsed.concurrency["cancel-in-progress"]).toBe(true);
      // No action, no checkout, and no expression inside a script.
      expect(job?.steps.every((step) => step.uses === undefined && !(step.run ?? "").includes("${{"))).toBe(true);
      expect(job?.steps.at(-1)?.run).toContain("mode=live");
      expect(job?.steps.at(-1)?.env?.DELIVERY_WORKFLOW).toBe("sandcastle-delivery.yml");
    });

    it("starts the delivery workflow under its own file name", () => {
      const [, trigger] = workflowsOf(scaffold({ workflowPath: ".github/workflows/deliver.yml" }));
      expect(trigger?.path).toBe(".github/workflows/drain-after-merge.yml");
      expect(trigger?.content).toContain("DELIVERY_WORKFLOW: deliver.yml");
    });

    it("scaffolds the same github-native + autoDrain config, caller workflow with LINEAR_API_KEY, and secret-free Drain After Merge for Linear", () => {
      const result = scaffold({ tracker: "linear", teamKey: "PLAT" });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const config = parseRunnerConfig(JSON.parse(result.files.find((file) => file.kind === "config")?.content ?? ""));
      expect(config).toMatchObject({
        ok: true,
        config: {
          tracker: { type: "linear", teamKey: "PLAT" },
          stack: { mode: "github-native", autoDrain: true },
        },
      });

      const [deliveryFile, triggerFile] = workflowsOf(result);
      const delivery = parseYaml(deliveryFile?.content ?? "") as {
        on: Record<string, unknown>;
        concurrency: unknown;
        jobs: { deliver: { permissions: unknown; with: Record<string, unknown>; secrets: Record<string, string> } };
      };
      expect(Object.keys(delivery.on)).toEqual(["workflow_dispatch"]);
      expect(delivery.concurrency).toEqual({ group: "sandcastle-delivery", "cancel-in-progress": false });
      expect(delivery.jobs.deliver.with["stack-drain"]).toBe(true);
      expect(delivery.jobs.deliver.secrets.LINEAR_API_KEY).toBe("${{ secrets.LINEAR_API_KEY }}");

      expect(triggerFile?.path).toBe(".github/workflows/drain-after-merge.yml");
      expect(triggerFile?.content).not.toContain("LINEAR_API_KEY");
      expect(triggerFile?.content).not.toContain("secrets.");
      expect(triggerFile?.content).not.toContain("actions/checkout");
      const trigger = parseYaml(triggerFile?.content ?? "") as {
        permissions: unknown;
        jobs: { start: { permissions: unknown } };
      };
      expect(trigger.permissions).toEqual({});
      expect(trigger.jobs.start.permissions).toEqual({ actions: "write" });
    });

    it.each([
      [{ tracker: "local-markdown", includeWorkflow: true }, /github-issues or linear/],
      [{ includeWorkflow: false }, /needs the delivery workflow/],
      [{ workflowPath: "ci/deliver.yml" }, /\.github\/workflows/],
      [{ workflowPath: ".github/workflows/a b.yml" }, /\.github\/workflows/],
      [{ workflowPath: ".github/workflows/drain-after-merge.yml" }, /different file name/],
    ] as const)("refuses %o", (options, reason) => {
      const result = scaffold(options);
      expect(result.ok ? "" : result.errors.join("; ")).toMatch(reason);
    });
  });
});
