import { describe, expect, it } from "vitest";
import { createSimulatedFactory } from "../src/adapters/simulated-factory.ts";
import { loadBundledSkills } from "../src/adapters/skills-loader.ts";
import { createInMemoryCheckpointStore } from "../src/core/checkpoint.ts";
import { brandSimulatedWriter } from "../src/core/claim-gate.ts";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import { runTicket } from "../src/core/delivery-engine.ts";
import { createRecordingNotifier, fixedClock } from "../src/core/engine-ports.ts";
import type { AgentRunRequest, GitWorkspace, ReviewRunOutcome, WorkSession } from "../src/core/git-workspace-port.ts";
import { COMPLETE_SIGNAL } from "../src/core/implement-outcome.ts";
import { DEFAULT_APPROVAL_CHECK_NAME, type IssueTrackerWriter, type TrackedTicket } from "../src/core/issue-tracker.ts";
import {
  CHANGED_FILES_DETAILS_SUMMARY,
  findClosingKeywords,
  MAKE_A_PR_SECTIONS,
  REVIEW_RECORD_SUMMARY,
  validateMakeAPrBody,
} from "../src/core/pr-copywriter.ts";
import { PROBE_ANSWER } from "../src/core/probe-prompt.ts";
import { previewQueue } from "../src/core/queue-preview.ts";
import { simulatedOutput, SIMULATION_REPORT } from "../src/core/simulated-clients.ts";
import { createSimulatedGitHost } from "../src/core/simulated-git-host.ts";
import { createSimulatedTracker } from "../src/core/simulated-tracker.ts";

const REPO = "example-org/example-repo";
const BASE_SHA = "1".repeat(40);
const HEAD_SHA = "2".repeat(40);
const skills = loadBundledSkills();

const defaultConfig = (() => {
  const res = parseRunnerConfig({ schemaVersion: 1 });
  if (!res.ok) throw new Error("invalid default config");
  return res.config;
})();

const deterministicConfig = (() => {
  const res = parseRunnerConfig({ schemaVersion: 1, prCopyMode: "deterministic" });
  if (!res.ok) throw new Error("invalid deterministic config");
  return res.config;
})();

const llmPrWriterConfig = (() => {
  const res = parseRunnerConfig({
    schemaVersion: 1,
    prCopyMode: "llm",
    verifiedCapabilities: { requireVerifiedModels: false },
  });
  if (!res.ok) throw new Error(`invalid llm config: ${res.issues.map((i) => i.message).join("; ")}`);
  return res.config;
})();

const validStubMakeAPrBody = (extraWhy = ""): string =>
  [
    "## Why",
    "",
    `The feature was missing before this change.${extraWhy ? ` ${extraWhy}` : ""} Ref: #7.`,
    "",
    "## What shipped",
    "",
    "- Callers can now use the clean feature safely.",
    "",
    "## Checks",
    "",
    "- Not checked: live external APIs.",
    "",
    "## Test it yourself",
    "",
    "About 2 minutes. Start with `git fetch origin && git checkout factory/issue-7`.",
    "",
    "### Command line",
    "",
    "1. `npm run check`",
    "   Expect: exits 0.",
    "",
    "## Decisions needed",
    "",
    "None. This can merge once reviewed.",
    "",
    "## Risk",
    "",
    "**Door:** two-way. **Blast radius:** new feature module only.",
  ].join("\n");

const SIM_HOST_ENV = {
  SANDCASTLE_CLAUDE_API_KEY: "dummy-claude-secret-key-987654321",
};

const makeSpec = (): TrackedTicket => ({
  id: "2",
  displayId: "#2",
  title: "Parent specification",
  state: "open",
  labels: ["ready-for-human"],
  parentId: null,
  subIssueCount: 2,
  body: "Keep core pure and never auto-merge.",
  blockedBy: { status: "loaded", items: [] },
  blocking: { status: "loaded", items: [] },
});

const makeTicket = (id: string, overrides: Partial<TrackedTicket> = {}): TrackedTicket => ({
  id,
  displayId: `#${id}`,
  title: `Deliver feature ${id}`,
  state: "open",
  labels: ["ready-for-agent", "factory:run"],
  parentId: "2",
  subIssueCount: 0,
  body: "## Acceptance criteria\n\n- [ ] Works cleanly.",
  blockedBy: { status: "loaded", items: [] },
  blocking: { status: "loaded", items: [] },
  ...overrides,
});

const simulatedProbeOk = async (req: {
  readonly assignment: { readonly harness: "claude-code" | "codex" | "antigravity" | "opencode"; readonly modelId: string };
  readonly env: Readonly<Record<string, string>>;
  readonly prompt: string;
}) => {
  const promptBytes = Buffer.byteLength(req.prompt.replace(/\n+$/, ""), "utf8");
  const visible = Object.keys(req.env).sort().join(",");
  const reportLine = JSON.stringify({
    type: SIMULATION_REPORT,
    harness: req.assignment.harness,
    promptBytes,
    promptRole: "yes",
    repoInstructions: "yes",
    visibleSecretNames: visible,
  });
  const out = simulatedOutput(req.assignment.harness, "ok", req.assignment.modelId, PROBE_ANSWER);
  return Promise.resolve({ lines: [reportLine, ...out.lines], exitCode: out.exitCode, timedOut: false });
};

const makeStubWorkspace = (
  options: {
    readonly existingTip?: string;
    readonly prWriterOutcome?: (req: AgentRunRequest) => ReviewRunOutcome;
    readonly fixText?: string;
    readonly liveBaseTip?: () => string;
  } = {},
) => {
  let implementCalls = 0;
  let reviewCalls = 0;
  let prWriterCalls = 0;
  let checkCalls = 0;

  const session: WorkSession = {
    runAgent: async (req) => {
      implementCalls += 1;
      const out = simulatedOutput(
        req.assignment?.harness ?? "claude-code",
        "ok",
        req.assignment?.modelId ?? "claude-opus-5-5",
        `Done.\n${COMPLETE_SIGNAL}`,
      );
      return Promise.resolve({ lines: out.lines, exitCode: 0, timedOut: false });
    },
    state: async () =>
      Promise.resolve({
        head: HEAD_SHA,
        newCommits: 2,
        differsFromBase: true,
        uncommitted: [],
        branchStatus: "ok",
      }),
    runCheck: async () => {
      checkCalls += 1;
      return Promise.resolve({ status: "passed" });
    },
    publish: async () => Promise.resolve({ status: "pushed" }),
    diffAgainstBase: async () =>
      Promise.resolve({
        baseBranch: "main",
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        diffStat: " src/feature.ts | 20 ++++++++++++++++++++\n 1 file changed, 20 insertions(+)",
        diff: "diff --git a/src/feature.ts b/src/feature.ts\n+export const ok = true;\n",
        changedFiles: ["src/feature.ts"],
        commitMessages: ["Add feature"],
      }),
    runReview: async (req) => {
      if (req.mode === "pr-writer") {
        prWriterCalls += 1;
        if (options.prWriterOutcome !== undefined) {
          return Promise.resolve(options.prWriterOutcome(req));
        }
        const out = simulatedOutput(
          req.assignment?.harness ?? "claude-code",
          "ok",
          req.assignment?.modelId ?? "claude-haiku-5-5",
          JSON.stringify({
            title: "Closes #7 add clean feature",
            body: validStubMakeAPrBody(`Fixes #7 with ${SIM_HOST_ENV.SANDCASTLE_CLAUDE_API_KEY} and cc @alice`),
          }),
        );
        return Promise.resolve({
          run: { lines: out.lines, exitCode: 0, timedOut: false },
          mutated: false,
          mutatedFiles: [],
        });
      }
      reviewCalls += 1;
      const out = simulatedOutput(
        req.assignment?.harness ?? "claude-code",
        "ok",
        req.assignment?.modelId ?? "claude-fable-5-2",
        JSON.stringify({
          verdict: "approve",
          summary: options.fixText ?? "All criteria met.",
          findings: [],
          priorFindings: [],
        }),
      );
      return Promise.resolve({
        run: { lines: out.lines, exitCode: 0, timedOut: false },
        mutated: false,
        mutatedFiles: [],
      });
    },
    checkBaseTip: async () => Promise.resolve(options.liveBaseTip ? options.liveBaseTip() : BASE_SHA),
    close: async () => Promise.resolve(),
  };

  const workspace: GitWorkspace = {
    inspect: async (ticketId, base) =>
      Promise.resolve({
        ticketId,
        base,
        baseTip: options.liveBaseTip ? options.liveBaseTip() : base.sha,
        existing:
          options.existingTip === undefined
            ? null
            : {
                tip: options.existingTip,
                assessment: { status: "valid", record: { ticketId, branch: base.branch, sha: base.sha } },
                containsBase: true,
              },
      }),
    open: async () => Promise.resolve(session),
  };

  return {
    workspace,
    counts: () => ({ implementCalls, reviewCalls, prWriterCalls, checkCalls }),
  };
};

describe("delivery-engine end-to-end pr-copy -> publish -> report", () => {
  it("completes deterministic opt-out pr-copy -> publish -> report with zero pr-writer LLM calls, six make-a-pr headings, redacted body, no closing keywords, and bound check run", async () => {
    const tracker = createSimulatedTracker({
      scope: REPO,
      tickets: [makeSpec(), makeTicket("7", { title: "Fixes #7 add safe parser" })],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });
    const host = createSimulatedGitHost({
      repo: REPO,
      appSlug: "sandcastle-review-app",
      branches: { main: BASE_SHA, "factory/issue-7": HEAD_SHA },
      ciChecks: [{ name: "ci/check", conclusion: "success" }],
    });
    const checkpoints = createInMemoryCheckpointStore();
    const notifier = createRecordingNotifier();
    const stub = makeStubWorkspace({
      fixText: `Approved; checked token=${SIM_HOST_ENV.SANDCASTLE_CLAUDE_API_KEY} and Fixes #7.`,
    });

    const result = await runTicket({
      repositoryId: REPO,
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      publisher: host.publisher,
      checkReporter: host.checkReporter,
      checkpoints,
      notifier,
      clock: fixedClock("2026-12-18T00:00:00.000Z"),
      runId: "run-full-1",
      config: deterministicConfig,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });

    expect(result.outcome).toBe("published");
    if (result.outcome !== "published") return;
    expect(result.prCopy.mode).toBe("deterministic");
    expect(result.autoMerge).toBe(false);
    expect(result.publishAction).toBe("created");
    expect(result.pull.number).toBe(1);
    expect(result.checkReport.status).toBe("reported");
    if (result.checkReport.status === "reported") {
      expect(result.checkReport.externalId).toBe(`pr-1:${BASE_SHA}`);
      expect(result.checkReport.checkRun.headSha).toBe(HEAD_SHA);
      expect(result.checkReport.checkRun.conclusion).toBe("success");
    }
    expect(result.stageUpdated).toBe(true);
    expect(result.next).toBe("human-review");
    expect(result.checkpoint?.stage).toBe("reported");
    expect(result.checkpoint?.publicationState?.checkReported).toBe(true);

    // Zero LLM pr-writer calls in deterministic opt-out mode!
    expect(stub.counts()).toEqual({ implementCalls: 1, reviewCalls: 1, prWriterCalls: 0, checkCalls: 1 });
    // Exact six make-a-pr sections present in order + collapsed details & review record!
    expect(validateMakeAPrBody(result.pull.body.split("<details>")[0] ?? "").ok).toBe(true);
    // Secret redacted and closing keywords neutralised!
    expect(result.pull.body).not.toContain(SIM_HOST_ENV.SANDCASTLE_CLAUDE_API_KEY);
    expect(result.pull.body).toContain("[redacted]");
    expect(result.pull.body).toContain(`<summary>${CHANGED_FILES_DETAILS_SUMMARY}</summary>`);
    expect(result.pull.body).toContain(`<summary>${REVIEW_RECORD_SUMMARY}</summary>`);
    expect(findClosingKeywords(result.pull.title)).toEqual([]);
    expect(findClosingKeywords(result.pull.body)).toEqual([]);
    // Ticket moved to awaiting-human (NOT closed/done!).
    expect(tracker.labels("7")).toContain("factory:awaiting-human");
    expect(notifier.events.map((e) => e.type)).toEqual([
      "run-started",
      "ready-for-review",
      "approved",
      "pr-published",
      "check-reported",
    ]);
  });

  it("holds dependants on failed check reporting, and retries ONLY check reporting without duplicate PRs or model calls", async () => {
    const ticket7 = makeTicket("7", {
      blocking: { status: "loaded", items: [{ id: "8", displayId: "#8", externalScope: null, state: "open" }] },
    });
    const ticket8 = makeTicket("8", {
      blockedBy: { status: "loaded", items: [{ id: "7", displayId: "#7", externalScope: null, state: "open" }] },
    });
    const tracker = createSimulatedTracker({
      scope: REPO,
      tickets: [makeSpec(), ticket7, ticket8],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });
    const host = createSimulatedGitHost({
      repo: REPO,
      appSlug: "sandcastle-review-app",
      branches: { main: BASE_SHA, "factory/issue-7": HEAD_SHA },
      ciChecks: [{ name: "ci/check", conclusion: "success" }],
    });
    const checkpoints = createInMemoryCheckpointStore();
    const stub = makeStubWorkspace({ existingTip: HEAD_SHA });
    let probeCalls = 0;

    // Run 1: PR #1 is created, then Check Report fails transiently (HTTP 503).
    host.failNextCheckReport("GitHub HTTP 503 Service Unavailable");
    const run1 = await runTicket({
      repositoryId: REPO,
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      publisher: host.publisher,
      checkReporter: host.checkReporter,
      checkpoints,
      config: defaultConfig,
      preflight: {
        kind: "run",
        hostEnv: SIM_HOST_ENV,
        probe: (req) => {
          probeCalls += 1;
          return simulatedProbeOk(req);
        },
      },
      prompt: { skills, checkCommand: "npm run check" },
    });

    expect(run1.outcome).toBe("published");
    if (run1.outcome !== "published") return;
    expect(run1.pull.number).toBe(1);
    expect(run1.checkReport.status).toBe("failed");
    expect(run1.next).toBe("retry-report");
    expect(run1.checkpoint?.stage).toBe("published");
    expect(run1.checkpoint?.publicationState?.checkReported).toBe(false);
    expect(tracker.labels("7")).not.toContain("factory:awaiting-human");

    // Sync simulated PRs into tracker and verify dependent Ticket #8 is HELD by previewQueue!
    tracker.setPulls(host.toPullRequestRecords());
    const policy = {
      ...(await tracker.readQueueSnapshot()).policy,
      stackMode: "branch" as const,
      approval: { checkName: DEFAULT_APPROVAL_CHECK_NAME, appSlug: "sandcastle-review-app", required: true },
    };
    const previewBeforeRetry = previewQueue(await tracker.readQueueSnapshot({ explicitTicketId: "8", policy }));
    expect(previewBeforeRetry.explicit?.verdict.kind).toBe("skip");
    if (previewBeforeRetry.explicit?.verdict.kind === "skip") {
      expect(previewBeforeRetry.explicit.verdict.code).toBe("waiting");
    }

    const countsBeforeRetry = stub.counts();
    const probesBeforeRetry = probeCalls;

    // Run 2: Retry — must reuse PR #1 (0 duplicate PRs!) and retry ONLY check reporting (0 model/probe/check calls!).
    const run2 = await runTicket({
      repositoryId: REPO,
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      publisher: host.publisher,
      checkReporter: host.checkReporter,
      checkpoints,
      config: defaultConfig,
      preflight: {
        kind: "run",
        hostEnv: SIM_HOST_ENV,
        probe: (req) => {
          probeCalls += 1;
          return simulatedProbeOk(req);
        },
      },
      prompt: { skills, checkCommand: "npm run check" },
    });

    expect(run2.outcome).toBe("published");
    if (run2.outcome !== "published") return;
    expect(run2.resumedFromCheckpoint).toBe(true);
    expect(run2.publishAction).toBe("reused");
    expect(run2.pull.number).toBe(1);
    expect(run2.checkReport.status).toBe("reported");
    expect(run2.next).toBe("human-review");
    expect(run2.checkpoint?.stage).toBe("reported");
    expect(tracker.labels("7")).toContain("factory:awaiting-human");

    // Zero repeated model/probe/check work and zero duplicate PRs!
    expect(probeCalls).toBe(probesBeforeRetry);
    expect(stub.counts()).toEqual(countsBeforeRetry);
    expect(host.stats().createCalls).toBe(1);
    expect(host.pulls()).toHaveLength(1);

    // Sync simulated PRs again: now dependent Ticket #8 is UNBLOCKED and stacks onto factory/issue-7!
    tracker.setPulls(host.toPullRequestRecords());
    const previewAfterRetry = previewQueue(await tracker.readQueueSnapshot({ explicitTicketId: "8", policy }));
    expect(previewAfterRetry.explicit?.verdict).toEqual({
      kind: "eligible",
      action: { kind: "start", base: { branch: "factory/issue-7", sha: HEAD_SHA, stack: "PR #1" } },
    });
  });

  it("supports optional LLM pr-writer mode with redaction/closing-keyword sanitisation, deterministic fallback on malformed output, and fail-closed rejection on checkout mutation", async () => {
    // 1. Default config (prCopyMode: "llm") -> valid make-a-pr output, sanitised, mention-defused, redacted!
    {
      const tracker = createSimulatedTracker({
        scope: REPO,
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });
      const host = createSimulatedGitHost({
        repo: REPO,
        branches: { main: BASE_SHA, "factory/issue-7": HEAD_SHA },
      });
      const stub = makeStubWorkspace();

      const res = await runTicket({
        repositoryId: REPO,
        ticketId: "7",
        mode: "simulated",
        writer: tracker.writer,
        tracker,
        workspace: stub.workspace,
        publisher: host.publisher,
        checkReporter: host.checkReporter,
        config: defaultConfig,
        preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
        prompt: { skills, checkCommand: "npm run check" },
      });

      expect(res.outcome).toBe("published");
      if (res.outcome !== "published") return;
      expect(stub.counts().prWriterCalls).toBe(1);
      expect(res.prCopy.mode).toBe("llm");
      expect(validateMakeAPrBody(res.pull.body.split("<details>")[0] ?? "").ok).toBe(true);
      expect(findClosingKeywords(res.pull.title)).toEqual([]);
      expect(findClosingKeywords(res.pull.body)).toEqual([]);
      expect(res.pull.body).not.toContain(SIM_HOST_ENV.SANDCASTLE_CLAUDE_API_KEY);
      expect(res.pull.body).not.toContain("@alice");
      expect(res.pull.body).toContain("[redacted]");
    }

    // 2. Malformed, wrong-shape, or timed-out LLM pr-writer output -> cleanly falls back to 6-section deterministic PR copy with warning!
    for (const failureCase of [
      {
        label: "malformed",
        outcome: (): ReviewRunOutcome => {
          const out = simulatedOutput("claude-code", "ok", "claude-haiku-5-5", "not valid tags or json");
          return { run: { lines: out.lines, exitCode: 0, timedOut: false }, mutated: false, mutatedFiles: [] };
        },
      },
      {
        label: "wrong-shape",
        outcome: (): ReviewRunOutcome => {
          const out = simulatedOutput(
            "claude-code",
            "ok",
            "claude-haiku-5-5",
            JSON.stringify({ title: "Old headings (#7)", body: "## Summary\n\nWrong headings." }),
          );
          return { run: { lines: out.lines, exitCode: 0, timedOut: false }, mutated: false, mutatedFiles: [] };
        },
      },
      {
        label: "timeout",
        outcome: (): ReviewRunOutcome => ({
          run: { lines: [], exitCode: undefined, timedOut: true },
          mutated: false,
          mutatedFiles: [],
        }),
      },
    ]) {
      const tracker = createSimulatedTracker({
        scope: REPO,
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });
      const host = createSimulatedGitHost({
        repo: REPO,
        branches: { main: BASE_SHA, "factory/issue-7": HEAD_SHA },
      });
      const stub = makeStubWorkspace({ prWriterOutcome: failureCase.outcome });

      const res = await runTicket({
        repositoryId: REPO,
        ticketId: "7",
        mode: "simulated",
        writer: tracker.writer,
        tracker,
        workspace: stub.workspace,
        publisher: host.publisher,
        checkReporter: host.checkReporter,
        config: llmPrWriterConfig,
        preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
        prompt: { skills, checkCommand: "npm run check" },
      });

      expect(res.outcome, failureCase.label).toBe("published");
      if (res.outcome !== "published") return;
      expect(res.prCopy.mode, failureCase.label).toBe("deterministic");
      expect(res.prCopy.warnings.some((w) => w.includes("fell back to deterministic")), failureCase.label).toBe(true);
      expect(validateMakeAPrBody(res.pull.body.split("<details>")[0] ?? "").ok, failureCase.label).toBe(true);
      expect(res.pull.body, failureCase.label).toContain("without a PR writer model");
    }

    // 3. Rogue LLM pr-writer mutating checkout -> ALWAYS fails closed and blocks without publishing!
    {
      const tracker = createSimulatedTracker({
        scope: REPO,
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });
      const host = createSimulatedGitHost({
        repo: REPO,
        branches: { main: BASE_SHA, "factory/issue-7": HEAD_SHA },
      });
      const stub = makeStubWorkspace({
        prWriterOutcome: () => {
          const out = simulatedOutput("claude-code", "ok", "claude-haiku-5-5", '{"title":"t","body":"b"}');
          return {
            run: { lines: out.lines, exitCode: 0, timedOut: false },
            mutated: true,
            mutatedFiles: ["src/feature.ts"],
            mutationDetail: "pr-writer modified src/feature.ts",
          };
        },
      });

      const res = await runTicket({
        repositoryId: REPO,
        ticketId: "7",
        mode: "simulated",
        writer: tracker.writer,
        tracker,
        workspace: stub.workspace,
        publisher: host.publisher,
        checkReporter: host.checkReporter,
        config: llmPrWriterConfig,
        preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
        prompt: { skills, checkCommand: "npm run check" },
      });

      expect(res.outcome).toBe("blocked");
      if (res.outcome !== "blocked") return;
      expect(res.reasons.map((r) => r.code)).toContain("pr-copy-failed");
      expect(host.pulls()).toEqual([]);
    }
  });

  it("runs the full end-to-end delivery pipeline against a real temporary git repository via simulated factory", async () => {
    const factory = await createSimulatedFactory({ enablePublishReport: true });
    try {
      const result = await factory.run({
        ticketId: "7",
        behaviour: "complete",
        reviewerBehaviour: "approve-after-fix-1",
        fixerBehaviour: "fix-clean",
      });

      expect(result.outcome).toBe("published");
      if (result.outcome !== "published") return;
      expect(result.prCopy.mode).toBe("llm");
      expect(result.fixCyclesRun).toBe(1);
      expect(result.pull.number).toBe(1);
      expect(result.pull.headSha).toBe(result.head);
      expect(result.pull.baseSha).toBe(result.base.sha);
      expect(result.checkReport.status).toBe("reported");
      expect(result.autoMerge).toBe(false);
      // Simulation mode produces the full 6-section make-a-pr format with zero real model calls!
      const beforeDetails = result.pull.body.split("<details>")[0] ?? "";
      expect(validateMakeAPrBody(beforeDetails).ok).toBe(true);
      for (const heading of MAKE_A_PR_SECTIONS) {
        expect(beforeDetails).toContain(`## ${heading}`);
      }
      expect(result.pull.body).toContain("greeting.sh");
      expect(result.pull.body).toContain(`<summary>${CHANGED_FILES_DETAILS_SUMMARY}</summary>`);
      expect(result.pull.body).toContain(`<summary>${REVIEW_RECORD_SUMMARY}</summary>`);
      expect(findClosingKeywords(result.pull.title)).toEqual([]);
      expect(findClosingKeywords(result.pull.body)).toEqual([]);
      expect(factory.tracker.labels("7")).toContain("factory:awaiting-human");
    } finally {
      factory.cleanup();
    }
  }, 15_000);

  it("refuses stale retry after PR publication when remote PR baseSha drifted without repeating model stages or posting a check run", async () => {
    const tracker = createSimulatedTracker({
      scope: REPO,
      tickets: [makeSpec(), makeTicket("7")],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });
    const host = createSimulatedGitHost({
      repo: REPO,
      appSlug: "sandcastle-review-app",
      branches: { main: BASE_SHA, "factory/issue-7": HEAD_SHA },
    });
    const checkpoints = createInMemoryCheckpointStore();
    const stub = makeStubWorkspace({ existingTip: HEAD_SHA });

    host.failNextCheckReport("temporary 503");
    const run1 = await runTicket({
      repositoryId: REPO,
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      publisher: host.publisher,
      checkReporter: host.checkReporter,
      checkpoints,
      config: defaultConfig,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });
    expect(run1.outcome).toBe("published");
    const countsAfterRun1 = stub.counts();

    // Mutate PR #1's baseSha on remote before retry!
    host.mutatePull(1, { baseSha: "9".repeat(40) });
    const run2 = await runTicket({
      repositoryId: REPO,
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      publisher: host.publisher,
      checkReporter: host.checkReporter,
      checkpoints,
      config: defaultConfig,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });

    expect(run2.outcome).toBe("blocked");
    if (run2.outcome !== "blocked") return;
    expect(run2.reasons.map((r) => r.code)).toContain("base-drift");
    // Must not repeat model stages or post a stale check run!
    expect(stub.counts()).toEqual(countsAfterRun1);
    expect(host.checkRuns()).toEqual([]);
  });

  it("runs default LLM pr-writer on a real temp git repo, strips closing keywords, and falls back on wrong-shape output", async () => {
    const factory = await createSimulatedFactory({
      config: llmPrWriterConfig,
      enablePublishReport: true,
    });
    try {
      const result = await factory.run({
        ticketId: "7",
        behaviour: "complete",
        reviewerBehaviour: "approve-first",
        prWriterBehaviour: "closing-keyword",
      });
      expect(result.outcome).toBe("published");
      if (result.outcome !== "published") return;
      expect(result.prCopy.mode).toBe("llm");
      expect(validateMakeAPrBody(result.pull.body.split("<details>")[0] ?? "").ok).toBe(true);
      expect(findClosingKeywords(result.pull.title)).toEqual([]);
      expect(findClosingKeywords(result.pull.body)).toEqual([]);
      expect(result.prCopy.neutralisedClosingKeywords.length).toBeGreaterThanOrEqual(2);
    } finally {
      factory.cleanup();
    }

    const fallbackFactory = await createSimulatedFactory({
      config: llmPrWriterConfig,
      enablePublishReport: true,
    });
    try {
      const res = await fallbackFactory.run({
        ticketId: "7",
        behaviour: "complete",
        reviewerBehaviour: "approve-first",
        prWriterBehaviour: "wrong-shape",
      });
      expect(res.outcome).toBe("published");
      if (res.outcome !== "published") return;
      expect(res.prCopy.mode).toBe("deterministic");
      expect(res.prCopy.warnings.some((w) => w.includes("fell back to deterministic"))).toBe(true);
      expect(validateMakeAPrBody(res.pull.body.split("<details>")[0] ?? "").ok).toBe(true);
    } finally {
      fallbackFactory.cleanup();
    }
  }, 20_000);

  it("reuses the saved LLM PR description on a resumed run without calling pr-writer again", async () => {
    const tracker = createSimulatedTracker({
      scope: REPO,
      tickets: [makeSpec(), makeTicket("7")],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });
    const host = createSimulatedGitHost({
      repo: REPO,
      appSlug: "sandcastle-review-app",
      branches: { main: BASE_SHA, "factory/issue-7": HEAD_SHA },
    });
    const checkpoints = createInMemoryCheckpointStore();
    const stub = makeStubWorkspace({ existingTip: HEAD_SHA });

    // Run 1: generates LLM PR copy, publishes PR #1, then check report fails transiently.
    host.failNextCheckReport("transient 503");
    const run1 = await runTicket({
      repositoryId: REPO,
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      publisher: host.publisher,
      checkReporter: host.checkReporter,
      checkpoints,
      config: defaultConfig,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });
    expect(run1.outcome).toBe("published");
    if (run1.outcome !== "published") return;
    expect(run1.prCopy.mode).toBe("llm");
    expect(stub.counts().prWriterCalls).toBe(1);
    const savedBody = run1.prCopy.body;

    // Run 2: resumes from checkpoint — must reuse exact saved description and make ZERO pr-writer calls!
    const run2 = await runTicket({
      repositoryId: REPO,
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      publisher: host.publisher,
      checkReporter: host.checkReporter,
      checkpoints,
      config: defaultConfig,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });
    expect(run2.outcome).toBe("published");
    if (run2.outcome !== "published") return;
    expect(run2.resumedFromCheckpoint).toBe(true);
    expect(run2.prCopy.mode).toBe("llm");
    expect(run2.prCopy.body).toBe(savedBody);
    expect(stub.counts().prWriterCalls).toBe(1);
  });

  it("links the published PR URL on awaiting-human with zero comments and warns without blocking on transient link failure", async () => {
    // 1. Happy path (withoutIndependentCheck, as in local runs): links PR URL and posts zero comments.
    {
      const tracker = createSimulatedTracker({
        scope: REPO,
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });
      const host = createSimulatedGitHost({
        repo: REPO,
        branches: { main: BASE_SHA, "factory/issue-7": HEAD_SHA },
      });
      const stub = makeStubWorkspace();

      const res = await runTicket({
        repositoryId: REPO,
        ticketId: "7",
        mode: "simulated",
        writer: tracker.writer,
        tracker,
        workspace: stub.workspace,
        publisher: host.publisher,
        withoutIndependentCheck: true,
        config: deterministicConfig,
        preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
        prompt: { skills, checkCommand: "npm run check" },
      });

      expect(res.outcome).toBe("published");
      if (res.outcome !== "published") return;
      expect(res.stageUpdated).toBe(true);
      expect(res.pullLinkWarning).toBeUndefined();
      expect(tracker.labels("7")).toContain("factory:awaiting-human");
      expect(tracker.linkedPulls("7")).toHaveLength(1);
      expect(tracker.linkedPulls("7")[0]?.url).toBe(res.pull.url);
      expect(tracker.posted("7")).toEqual([]);
    }

    // 2. Transient linkPullRequest failure: preserves awaiting-human, emits redacted warning, posts zero comments.
    {
      const tracker = createSimulatedTracker({
        scope: REPO,
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });
      const failingWriter = brandSimulatedWriter<IssueTrackerWriter>({
        setStage: (id, stage) => tracker.setStage(id, stage),
        postHandover: (id, body) => tracker.postHandover(id, body),
        linkPullRequest: () =>
          Promise.reject(new Error(`Linear HTTP 503 for token ${SIM_HOST_ENV.SANDCASTLE_CLAUDE_API_KEY}`)),
        markDone: (id) => tracker.markDone(id),
      });
      const host = createSimulatedGitHost({
        repo: REPO,
        branches: { main: BASE_SHA, "factory/issue-7": HEAD_SHA },
      });
      const stub = makeStubWorkspace();

      const res = await runTicket({
        repositoryId: REPO,
        ticketId: "7",
        mode: "simulated",
        writer: failingWriter,
        tracker,
        workspace: stub.workspace,
        publisher: host.publisher,
        withoutIndependentCheck: true,
        config: deterministicConfig,
        preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
        prompt: { skills, checkCommand: "npm run check" },
      });

      expect(res.outcome).toBe("published");
      if (res.outcome !== "published") return;
      expect(res.stageUpdated).toBe(true);
      expect(res.next).toBe("human-review");
      expect(res.pullLinkWarning).toContain("HTTP 503");
      expect(res.pullLinkWarning).not.toContain(SIM_HOST_ENV.SANDCASTLE_CLAUDE_API_KEY);
      expect(tracker.labels("7")).toContain("factory:awaiting-human");
      expect(tracker.labels("7")).not.toContain("factory:blocked");
      expect(tracker.posted("7")).toEqual([]);
    }
  });
});
