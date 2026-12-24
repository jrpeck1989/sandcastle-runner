import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runActionStage } from "../src/action/stages.ts";
import { runPreflightCommand } from "../src/adapters/preflight-runner.ts";
import { createTempProject } from "../src/adapters/temp-project.ts";
import { createFakeGitHub } from "./helpers/fake-github.ts";
import { createFakeLinearServer } from "./helpers/fake-linear.ts";
import {
  ACTION_STAGES,
  DELIVERY_PLAN_SCHEMA_VERSION,
  errorCommand,
  fixCyclesForScope,
  formatGitHubOutputs,
  parseDeliveryPlan,
  planProviderTopology,
  providerSecretSlotNames,
  validateDrainContext,
  validateEngineerContext,
  validatePlanClaimContext,
  validatePublishContext,
  validateReportContext,
  validateSettleContext,
  type DeliveryPlanRecord,
} from "../src/core/action-stages.ts";
import { parseRunnerConfig } from "../src/core/config-schema.ts";

const configFrom = (raw: Record<string, unknown>) => {
  const parsed = parseRunnerConfig({
    schemaVersion: 1,
    verifiedCapabilities: { requireVerifiedModels: false },
    ...raw,
  });
  if (!parsed.ok) throw new Error(parsed.issues.map((i) => i.message).join("; "));
  return parsed.config;
};

describe("action-stages pure core", () => {
  it("exposes the canonical trusted action stages", () => {
    expect(ACTION_STAGES).toEqual([
      "plan-claim",
      "engineer",
      "publish",
      "report",
      "settle",
      "preflight",
      "simulate",
      "stack",
      "record-delivery",
      "drain",
      "continue-drain",
    ]);
  });

  it.each([
    ["all", 5, 0, 5],
    ["review", 5, 0, 3],
    ["review", 5, 1, 4],
    ["fix", 5, 3, 5],
    ["fix", 2, 1, 2],
    ["review", 3, 3, 3],
  ] as const)("stops scope %s with a budget of %i, of which %i are used, at %i fix cycles", (scope, budget, used, stop) => {
    expect(fixCyclesForScope(scope, budget, used)).toBe(stop);
  });

  describe("planProviderTopology", () => {
    it("uses single-provider fast path when all active roles share one harness and prCopyMode is deterministic", () => {
      const config = configFrom({
        prCopyMode: "deterministic",
        roles: {
          implement: { preset: "claude-opus" },
          fix: { preset: "claude-opus" },
          review: { preset: "claude-fable" },
        },
      });
      const topology = planProviderTopology(config);
      expect(topology).toEqual({
        mode: "single-provider",
        requiresProviderSplit: false,
        singleProvider: "claude-code",
        activeHarnesses: ["claude-code"],
        roleProviders: {
          implement: "claude-code",
          review: "claude-code",
          fix: "claude-code",
          prWriter: null,
        },
      });
    });

    it("ignores default claude pr-writer when prCopyMode is deterministic so non-Claude pipelines stay single-provider", () => {
      const config = configFrom({
        prCopyMode: "deterministic",
        roles: {
          implement: { preset: "codex-sol" },
          fix: { preset: "codex-sol" },
          review: { preset: "codex-astra" },
        },
      });
      const topology = planProviderTopology(config);
      expect(topology.mode).toBe("single-provider");
      expect(topology.singleProvider).toBe("codex");
      expect(topology.roleProviders.prWriter).toBeNull();
    });

    it("switches to provider-separated mode when implement and review use different harnesses", () => {
      const config = configFrom({
        prCopyMode: "deterministic",
        roles: {
          implement: { preset: "opencode-deepseek" },
          fix: { preset: "opencode-deepseek" },
          review: { preset: "claude-fable" },
        },
      });
      const topology = planProviderTopology(config);
      expect(topology).toEqual({
        mode: "provider-separated",
        requiresProviderSplit: true,
        singleProvider: null,
        activeHarnesses: ["opencode", "claude-code"],
        roleProviders: {
          implement: "opencode",
          review: "claude-code",
          fix: "opencode",
          prWriter: null,
        },
      });
    });

    it("keeps single-provider fast path with default llm prCopyMode because pr-writer inherits implementer provider", () => {
      const claudeConfig = configFrom({
        roles: {
          implement: { preset: "claude-opus" },
          fix: { preset: "claude-opus" },
          review: { preset: "claude-fable" },
        },
      });
      expect(claudeConfig.prCopyMode).toBe("llm");
      expect(planProviderTopology(claudeConfig)).toEqual({
        mode: "single-provider",
        requiresProviderSplit: false,
        singleProvider: "claude-code",
        activeHarnesses: ["claude-code"],
        roleProviders: {
          implement: "claude-code",
          review: "claude-code",
          fix: "claude-code",
          prWriter: "claude-code",
        },
      });

      const codexConfig = configFrom({
        roles: {
          implement: { preset: "codex-sol" },
          fix: { preset: "codex-sol" },
          review: { preset: "codex-astra" },
        },
      });
      expect(codexConfig.prCopyMode).toBe("llm");
      expect(planProviderTopology(codexConfig)).toEqual({
        mode: "single-provider",
        requiresProviderSplit: false,
        singleProvider: "codex",
        activeHarnesses: ["codex"],
        roleProviders: {
          implement: "codex",
          review: "codex",
          fix: "codex",
          prWriter: "codex",
        },
      });
    });

    it("includes pr-writer harness when prCopyMode is llm and triggers split if distinct", () => {
      const config = configFrom({
        prCopyMode: "llm",
        roles: {
          implement: { preset: "codex-sol" },
          fix: { preset: "codex-sol" },
          review: { preset: "codex-astra" },
          "pr-writer": { preset: "claude-haiku" },
        },
      });
      const topology = planProviderTopology(config);
      expect(topology.mode).toBe("provider-separated");
      expect(topology.activeHarnesses).toEqual(["codex", "claude-code"]);
      expect(topology.roleProviders.prWriter).toBe("claude-code");
    });

    it("maps each harness to its exact host secret variable names", () => {
      expect(new Set(providerSecretSlotNames("claude-code"))).toEqual(
        new Set(["SANDCASTLE_CLAUDE_API_KEY", "SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN"]),
      );
      expect(new Set(providerSecretSlotNames("codex"))).toEqual(
        new Set(["SANDCASTLE_CODEX_API_KEY", "SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN"]),
      );
      expect(providerSecretSlotNames("antigravity")).toEqual(["SANDCASTLE_ANTIGRAVITY_API_KEY"]);
      expect(providerSecretSlotNames("opencode")).toEqual(["SANDCASTLE_OPENROUTER_API_KEY"]);
    });
  });

  describe("validatePlanClaimContext", () => {
    const validLiveEnv: Record<string, string> = {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REPOSITORY: "example-org/example-repo",
      GITHUB_ACTOR: "maintainer",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REF_PROTECTED: "true",
      GITHUB_TOKEN: "dummy-plan-token",
    };

    it("accepts a trusted manual dispatch on the protected default branch with zero provider or review-app secrets", () => {
      expect(
        validatePlanClaimContext({
          mode: "live",
          env: validLiveEnv,
          defaultBranch: "main",
        }),
      ).toEqual([]);
    });

    it("refuses pull_request, pull_request_target, unprotected refs, debug mode, provider secrets, and review-app keys", () => {
      const problems = validatePlanClaimContext({
        mode: "live",
        defaultBranch: "main",
        env: {
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "pull_request_target",
          GITHUB_REPOSITORY: "example-org/example-repo",
          GITHUB_ACTOR: "",
          GITHUB_REF: "refs/heads/feature/untrusted",
          GITHUB_REF_PROTECTED: "false",
          RUNNER_DEBUG: "1",
          SANDCASTLE_CLAUDE_API_KEY: "",
          SANDCASTLE_REVIEW_APP_PRIVATE_KEY: "dummy-key",
        },
      });
      expect(problems.some((p) => p.includes("pull_request_target"))).toBe(true);
      expect(problems.some((p) => p.includes("protected"))).toBe(true);
      expect(problems.some((p) => p.includes("refs/heads/main"))).toBe(true);
      expect(problems.some((p) => p.includes("GITHUB_ACTOR"))).toBe(true);
      expect(problems.some((p) => p.includes("RUNNER_DEBUG"))).toBe(true);
      expect(problems.some((p) => p.includes("SANDCASTLE_CLAUDE_API_KEY"))).toBe(true);
      expect(problems.some((p) => p.includes("SANDCASTLE_REVIEW_APP_PRIVATE_KEY"))).toBe(true);
    });
  });

  describe("validateEngineerContext", () => {
    it("accepts a clean single-provider engineer environment with zero GitHub credentials", () => {
      expect(
        validateEngineerContext({
          mode: "live",
          provider: "claude-code",
          env: {
            GITHUB_ACTIONS: "true",
            SANDCASTLE_CLAUDE_API_KEY: "dummy-claude-key",
          },
        }),
      ).toEqual([]);
    });

    it("refuses any GitHub token, App key, Linear key, foreign provider secret, or forbidden .sandcastle/.env", () => {
      const problems = validateEngineerContext({
        mode: "live",
        provider: "claude-code",
        env: {
          GITHUB_TOKEN: "",
          SANDCASTLE_APP_PRIVATE_KEY: "dummy-app-key",
          SANDCASTLE_REVIEW_APP_CLIENT_ID: "dummy-id",
          LINEAR_API_KEY: "",
          SANDCASTLE_CLAUDE_API_KEY: "dummy-claude-key",
          SANDCASTLE_CODEX_API_KEY: "",
          RUNNER_DEBUG: "1",
        },
        sandboxEnvFile: "ANTHROPIC_API_KEY=\n",
      });
      expect(problems.some((p) => p.includes("GITHUB_TOKEN"))).toBe(true);
      expect(problems.some((p) => p.includes("SANDCASTLE_APP_PRIVATE_KEY"))).toBe(true);
      expect(problems.some((p) => p.includes("SANDCASTLE_REVIEW_APP_CLIENT_ID"))).toBe(true);
      expect(problems.some((p) => p.includes("LINEAR_API_KEY"))).toBe(true);
      expect(problems.some((p) => p.includes("SANDCASTLE_CODEX_API_KEY"))).toBe(true);
      expect(problems.some((p) => p.includes("RUNNER_DEBUG"))).toBe(true);
      expect(problems.some((p) => p.includes(".sandcastle/.env"))).toBe(true);
    });

    it("refuses any real provider credentials in simulated mode", () => {
      const problems = validateEngineerContext({
        mode: "simulated",
        provider: "claude-code",
        env: {
          SANDCASTLE_CLAUDE_API_KEY: "dummy-key",
        },
      });
      expect(problems.some((p) => p.includes("SANDCASTLE_CLAUDE_API_KEY"))).toBe(true);
    });
  });

  describe("validatePublishContext and validateReportContext", () => {
    it("enforces strict separation between publish and report credentials and rejects provider keys", () => {
      expect(
        validatePublishContext({
          env: { GITHUB_PUBLISH_TOKEN: "dummy-publish" },
        }),
      ).toEqual([]);

      const publishProblems = validatePublishContext({
        env: {
          SANDCASTLE_CLAUDE_API_KEY: "",
          SANDCASTLE_REVIEW_APP_PRIVATE_KEY: "dummy-review-key",
          GITHUB_REPORT_TOKEN: "dummy-report",
          LINEAR_API_KEY: "dummy-linear",
        },
      });
      expect(publishProblems.some((p) => p.includes("SANDCASTLE_CLAUDE_API_KEY"))).toBe(true);
      expect(publishProblems.some((p) => p.includes("SANDCASTLE_REVIEW_APP_PRIVATE_KEY"))).toBe(true);
      expect(publishProblems.some((p) => p.includes("GITHUB_REPORT_TOKEN"))).toBe(true);
      expect(publishProblems.some((p) => p.includes("LINEAR_API_KEY"))).toBe(true);

      expect(
        validateDrainContext({
          env: { GITHUB_PUBLISH_TOKEN: "dummy-drain", LINEAR_API_KEY: "dummy-linear" },
        }),
      ).toEqual([]);
      const drainProblems = validateDrainContext({
        env: {
          SANDCASTLE_CLAUDE_API_KEY: "",
          SANDCASTLE_REVIEW_APP_PRIVATE_KEY: "dummy-review-key",
          GITHUB_REPORT_TOKEN: "dummy-report",
        },
      });
      expect(drainProblems.some((p) => p.includes("SANDCASTLE_CLAUDE_API_KEY"))).toBe(true);
      expect(drainProblems.some((p) => p.includes("SANDCASTLE_REVIEW_APP_PRIVATE_KEY"))).toBe(true);
      expect(drainProblems.some((p) => p.includes("GITHUB_REPORT_TOKEN"))).toBe(true);

      expect(
        validateReportContext({
          env: { GITHUB_REPORT_TOKEN: "dummy-report" },
        }),
      ).toEqual([]);

      const reportProblems = validateReportContext({
        env: {
          SANDCASTLE_CODEX_API_KEY: "dummy-codex",
          SANDCASTLE_APP_PRIVATE_KEY: "dummy-app-key",
          LINEAR_API_KEY: "dummy-linear",
        },
      });
      expect(reportProblems.some((p) => p.includes("SANDCASTLE_CODEX_API_KEY"))).toBe(true);
      expect(reportProblems.some((p) => p.includes("SANDCASTLE_APP_PRIVATE_KEY"))).toBe(true);
      expect(reportProblems.some((p) => p.includes("LINEAR_API_KEY"))).toBe(true);
    });
  });

  describe("validateSettleContext", () => {
    it("accepts the delivery App token and Linear key, and refuses provider and review-app credentials", () => {
      expect(validateSettleContext({ env: { GITHUB_TOKEN: "dummy-settle", LINEAR_API_KEY: "dummy-linear" } })).toEqual([]);
      const problems = validateSettleContext({
        env: {
          SANDCASTLE_CODEX_API_KEY: "",
          SANDCASTLE_REVIEW_APP_PRIVATE_KEY: "dummy-review-key",
          GITHUB_REPORT_TOKEN: "dummy-report",
        },
      });
      expect(problems.some((p) => p.includes("SANDCASTLE_CODEX_API_KEY"))).toBe(true);
      expect(problems.some((p) => p.includes("SANDCASTLE_REVIEW_APP_PRIVATE_KEY"))).toBe(true);
      expect(problems.some((p) => p.includes("GITHUB_REPORT_TOKEN"))).toBe(true);
    });
  });

  describe("parseDeliveryPlan and GitHub output formatting", () => {
    it("round-trips a valid delivery plan and rejects malformed plans", () => {
      const plan: DeliveryPlanRecord = {
        schemaVersion: DELIVERY_PLAN_SCHEMA_VERSION,
        mode: "live",
        repositoryId: "example-org/example-repo",
        defaultBranch: "main",
        runId: "run-123",
        shouldRun: true,
        ticketId: "42",
        displayId: "#42",
        branch: "factory/issue-42",
        baseBranch: "main",
        baseSha: "a".repeat(40),
        providerTopology: {
          mode: "provider-separated",
          requiresProviderSplit: true,
          singleProvider: null,
          activeHarnesses: ["codex", "claude-code"],
          roleProviders: {
            implement: "codex",
            review: "claude-code",
            fix: "codex",
            prWriter: null,
          },
        },
        stackMode: "branch",
        autoDrain: false,
      };
      const parsed = parseDeliveryPlan(JSON.parse(JSON.stringify(plan)) as unknown);
      expect(parsed).toEqual({ ok: true, plan });

      const bad = parseDeliveryPlan({ ...plan, baseSha: "not-a-sha" });
      expect(bad.ok).toBe(false);

      const rejecting = { ...plan, mode: "simulated", simulatedReview: "reject" } as const;
      expect(parseDeliveryPlan(rejecting)).toEqual({ ok: true, plan: rejecting });
      expect(parseDeliveryPlan({ ...rejecting, mode: "live" }).ok).toBe(false);
      expect(parseDeliveryPlan({ ...rejecting, simulatedReview: "maybe" }).ok).toBe(false);
    });

    it("escapes error annotations and formats safe multiline GitHub outputs", () => {
      expect(errorCommand("line1\n::set-output::evil\r100%")).toBe(
        "::error::line1%0A::set-output::evil%0D100%25\n",
      );
      const formatted = formatGitHubOutputs({ ticket_id: "42", summary: "line1\nline2" }, "DELIM");
      expect(formatted).toBe("ticket_id<<DELIM\n42\nDELIM\nsummary<<DELIM\nline1\nline2\nDELIM\n");
    });
  });

  describe("runActionStage boundary enforcement", () => {
    const tempDirs: string[] = [];
    afterEach(() => {
      while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      }
    });

    it("refuses cross-boundary credentials on plan-claim, engineer, publish, and report and redacts secrets in annotations", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sandcastle-stage-"));
      tempDirs.push(dir);
      writeFileSync(join(dir, "sandcastle-runner.config.json"), JSON.stringify({ schemaVersion: 1, checks: { command: "true" } }));

      const badPlan = await runActionStage({
        cwd: dir,
        env: {
          INPUT_STAGE: "plan-claim",
          INPUT_MODE: "live",
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "pull_request_target",
          SANDCASTLE_CLAUDE_API_KEY: "dummy-leaked-provider-secret",
        },
      });
      expect(badPlan.exitCode).toBe(1);
      expect(badPlan.stdout).toContain("pull_request_target");
      expect(badPlan.stdout).toContain("SANDCASTLE_CLAUDE_API_KEY");
      expect(badPlan.stdout).not.toContain("dummy-leaked-provider-secret");

      const badEngineer = await runActionStage({
        cwd: dir,
        env: {
          INPUT_STAGE: "engineer",
          INPUT_MODE: "live",
          INPUT_PROVIDER: "claude-code",
          SANDCASTLE_CLAUDE_API_KEY: "dummy-claude-secret",
          SANDCASTLE_CODEX_API_KEY: "dummy-codex-secret",
          GITHUB_TOKEN: "dummy-github-secret",
        },
      });
      expect(badEngineer.exitCode).toBe(1);
      expect(badEngineer.stdout).toContain("GITHUB_TOKEN");
      expect(badEngineer.stdout).toContain("SANDCASTLE_CODEX_API_KEY");
      expect(badEngineer.stdout).not.toContain("dummy-codex-secret");
      expect(badEngineer.stdout).not.toContain("dummy-github-secret");

      const badPublish = await runActionStage({
        cwd: dir,
        env: {
          INPUT_STAGE: "publish",
          INPUT_MODE: "live",
          SANDCASTLE_REVIEW_APP_PRIVATE_KEY: "dummy-review-key",
        },
      });
      expect(badPublish.exitCode).toBe(1);
      expect(badPublish.stdout).toContain("SANDCASTLE_REVIEW_APP_PRIVATE_KEY");
      expect(badPublish.stdout).not.toContain("dummy-review-key");

      const badReport = await runActionStage({
        cwd: dir,
        env: {
          INPUT_STAGE: "report",
          INPUT_MODE: "live",
          SANDCASTLE_APP_PRIVATE_KEY: "dummy-publish-key",
          LINEAR_API_KEY: "dummy-linear-key",
        },
      });
      expect(badReport.exitCode).toBe(1);
      expect(badReport.stdout).toContain("SANDCASTLE_APP_PRIVATE_KEY");
      expect(badReport.stdout).toContain("LINEAR_API_KEY");

      const disabledStack = await runActionStage({
        cwd: dir,
        env: {
          INPUT_STAGE: "stack",
          INPUT_MODE: "simulated",
        },
      });
      expect(disabledStack.exitCode).toBe(0);
      expect(disabledStack.stdout).toContain('"status": "disabled"');
    });

    it("scopes provider preflight to include that provider's pr-writer preset under default llm prCopyMode and honors deterministic override", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sandcastle-preflight-scope-"));
      tempDirs.push(dir);
      writeFileSync(join(dir, "AGENTS.md"), "# Test repo\n");
      writeFileSync(
        join(dir, "sandcastle-runner.config.json"),
        JSON.stringify({
          schemaVersion: 1,
          verifiedCapabilities: { requireVerifiedModels: false },
          roles: {
            implement: { preset: "codex-sol", credentialMode: "subscription" },
            fix: { preset: "codex-sol", credentialMode: "subscription" },
            review: { preset: "codex-astra", credentialMode: "subscription" },
          },
        }),
      );

      const llmPreflight = await runPreflightCommand({
        cwd: dir,
        env: {},
        mode: "simulated",
        provider: "codex",
        scenario: "success",
      });
      expect(llmPreflight.exitCode).toBe(0);
      expect(llmPreflight.report?.roles.map((r) => r.role)).toEqual(["implement", "review", "fix", "pr-writer"]);
      const prWriterRole = llmPreflight.report?.roles.find((r) => r.role === "pr-writer");
      expect(prWriterRole?.harness).toBe("codex");
      expect(prWriterRole?.assignment?.preset).toBe("codex-luna");
      expect(prWriterRole?.assignment?.credentialMode).toBe("subscription");

      writeFileSync(
        join(dir, "sandcastle-runner.config.json"),
        JSON.stringify({
          schemaVersion: 1,
          prCopyMode: "deterministic",
          verifiedCapabilities: { requireVerifiedModels: false },
        }),
      );
      const detPreflight = await runPreflightCommand({
        cwd: dir,
        env: {},
        mode: "simulated",
        provider: "codex",
        scenario: "success",
      });
      expect(detPreflight.exitCode).toBe(0);
      expect(detPreflight.report?.roles.map((r) => r.role)).toEqual(["implement", "review", "fix"]);
    });

    it("drops the runner-injected ACTIONS_RUNTIME_TOKEN before the live preflight guard, so `uses: ./` runs are not refused", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sandcastle-preflight-runtime-token-"));
      tempDirs.push(dir);
      writeFileSync(join(dir, "AGENTS.md"), "# Test repo\n");
      // GitHub injects ACTIONS_RUNTIME_TOKEN into every JavaScript action step.
      // A wrong confirmation stops the run at the guard, before any container starts.
      const env: Record<string, string | undefined> = {
        INPUT_STAGE: "preflight",
        INPUT_MODE: "live",
        INPUT_PROVIDER: "antigravity",
        INPUT_CHECK: "live",
        INPUT_CONFIRM: "not the confirmation",
        INPUT_DEFAULT_BRANCH: "main",
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_PROTECTED: "true",
        SANDCASTLE_PROVIDER_MODE: "live",
        SANDCASTLE_ANTIGRAVITY_API_KEY: "test-antigravity-key",
        ACTIONS_RUNTIME_TOKEN: "runner-injected-token",
      };

      const result = await runActionStage({ cwd: dir, env });

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain("Confirmation mismatch");
      expect(result.stdout).not.toContain("ACTIONS_RUNTIME_TOKEN");
      expect("ACTIONS_RUNTIME_TOKEN" in env).toBe(false);
    });

    it("auto-discovers a single-team Linear workspace in live Plan & Claim without teamKey, caches team ID, and refuses multi-team workspaces unless an explicit ticket is provided", async () => {
      const project = await createTempProject();
      tempDirs.push(project.root);
      writeFileSync(
        join(project.repoDir, "sandcastle-runner.config.json"),
        JSON.stringify({
          schemaVersion: 1,
          tracker: { type: "linear" },
        }),
      );

      const apiKey = "dummy-linear-plan-claim-key";
      const github = createFakeGitHub([], { defaultBranchSha: await project.remoteTip("main") });
      const routeFetch = (linearFetch: typeof fetch): typeof fetch => (input, init) => {
        const url = input instanceof Request ? input.url : input.toString();
        return url.includes("api.linear.app") ? linearFetch(input, init) : github.fetchFn(input, init);
      };
      const baseEnv: Record<string, string> = {
        INPUT_STAGE: "plan-claim",
        INPUT_MODE: "live",
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REPOSITORY: "example-org/example-repo",
        GITHUB_ACTOR: "maintainer",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_PROTECTED: "true",
        GITHUB_TOKEN: "dummy-github-plan-claim-token",
        LINEAR_API_KEY: apiKey,
      };

      const singleTeam = createFakeLinearServer(
        [
          {
            id: "OPS-250",
            uuid: "uuid-ops-250",
            title: "Ship single-team Linear discovery",
            teamKey: "OPS",
            labels: ["ready-for-agent", "factory:run"],
          },
        ],
        {
          apiKey,
          teams: [{ id: "team-uuid-ops", key: "OPS" }],
        },
      );

      const claimed = await runActionStage({
        cwd: project.repoDir,
        env: baseEnv,
        fetchFn: routeFetch(singleTeam.fetchFn),
      });
      expect(claimed.exitCode).toBe(0);
      expect(JSON.parse(claimed.stdout)).toMatchObject({
        shouldRun: true,
        ticketId: "OPS-250",
        displayId: "OPS-250",
      });
      expect(singleTeam.requests.filter((r) => r.operation === "ListTeams")).toHaveLength(1);
      expect(singleTeam.requests.filter((r) => r.operation === "GetTeam")).toHaveLength(0);
      expect(singleTeam.issuesById.get("OPS-250")?.labels.map((l) => l.name)).toContain("factory:implementing");

      const multiTeam = createFakeLinearServer(
        [
          { id: "ENG-10", title: "ENG task", teamKey: "ENG", labels: ["ready-for-agent", "factory:run"] },
          {
            id: "OPS-250",
            uuid: "uuid-ops-250",
            title: "OPS task",
            teamKey: "OPS",
            labels: ["ready-for-agent", "factory:run"],
          },
        ],
        {
          apiKey,
          teams: [
            { id: "team-uuid-eng", key: "ENG" },
            { id: "team-uuid-ops", key: "OPS" },
          ],
        },
      );

      const multiRefused = await runActionStage({
        cwd: project.repoDir,
        env: baseEnv,
        fetchFn: routeFetch(multiTeam.fetchFn),
      });
      expect(multiRefused.exitCode).toBe(1);
      expect(multiRefused.stdout).toContain("ENG, OPS");
      expect(multiRefused.stdout).toContain("tracker.teamKey");
      expect(multiTeam.mutations).toHaveLength(0);

      const multiExplicit = await runActionStage({
        cwd: project.repoDir,
        env: { ...baseEnv, INPUT_TICKET: "OPS-250" },
        fetchFn: routeFetch(multiTeam.fetchFn),
      });
      expect(multiExplicit.exitCode).toBe(0);
      expect(JSON.parse(multiExplicit.stdout)).toMatchObject({
        shouldRun: true,
        ticketId: "OPS-250",
      });
      expect(multiTeam.issuesById.get("OPS-250")?.labels.map((l) => l.name)).toContain("factory:implementing");
    });
  });
});
