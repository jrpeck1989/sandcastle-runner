import { describe, expect, it } from "vitest";
import { loadBundledSkills } from "../src/adapters/skills-loader.ts";
import { createInMemoryCheckpointStore } from "../src/core/checkpoint.ts";
import {
  brandLiveWriter,
  brandSimulatedWriter,
  type LiveRepositoryWriter,
} from "../src/core/claim-gate.ts";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import { runTicket } from "../src/core/delivery-engine.ts";
import { createRecordingNotifier, fixedClock, type GitHost } from "../src/core/engine-ports.ts";
import type { AgentRunRequest, GitWorkspace, ReviewRunOutcome, WorkSession } from "../src/core/git-workspace-port.ts";
import { renderHandover } from "../src/core/implement-handover.ts";
import { COMPLETE_SIGNAL, blockedSignal } from "../src/core/implement-outcome.ts";
import { resolveLabelVocabulary, type IssueTrackerWriter, type TrackedTicket } from "../src/core/issue-tracker.ts";
import { createLiveProofAuthority } from "../src/core/live-proof.ts";
import { PROBE_ANSWER } from "../src/core/probe-prompt.ts";
import { REVIEW_VERDICT_JSON_SCHEMA, type ReviewFinding } from "../src/core/review-verdict.ts";
import { simulatedOutput, SIMULATION_REPORT } from "../src/core/simulated-clients.ts";
import { createSimulatedTracker } from "../src/core/simulated-tracker.ts";

const BASE_SHA = "1".repeat(40);
const STACK_BASE_SHA = "2".repeat(40);
const HEAD_SHA = "3".repeat(40);
const MOVED_BASE_SHA = "9".repeat(40);
const skills = loadBundledSkills();

const defaultConfig = (() => {
  const res = parseRunnerConfig({ schemaVersion: 1 });
  if (!res.ok) throw new Error("unexpected invalid config");
  return res.config;
})();

const SIM_HOST_ENV = {
  SANDCASTLE_CLAUDE_API_KEY: "dummy-claude-api-key-123456",
};

const makeTicket = (id: string, overrides: Partial<TrackedTicket> = {}): TrackedTicket => ({
  id,
  displayId: `#${id}`,
  title: `Ticket ${id}`,
  state: "open",
  labels: ["ready-for-agent", "factory:run"],
  parentId: "2",
  subIssueCount: 0,
  body: "## Acceptance criteria\n\n- [ ] Works end-to-end.",
  blockedBy: { status: "loaded", items: [] },
  blocking: { status: "loaded", items: [] },
  ...overrides,
});

const makeSpec = (body = "Keep core pure and never auto-merge."): TrackedTicket => ({
  id: "2",
  displayId: "#2",
  title: "Parent specification",
  state: "open",
  labels: ["ready-for-human"],
  parentId: null,
  subIssueCount: 1,
  body,
  blockedBy: { status: "loaded", items: [] },
  blocking: { status: "loaded", items: [] },
});

const makeFinding = (id: string, overrides: Partial<ReviewFinding> = {}): ReviewFinding => ({
  id,
  axis: "correctness",
  severity: "blocking",
  file: "src/app.ts",
  line: 12,
  summary: `Defect ${id}`,
  evidence: `src/app.ts:12 missing edge-case guard (${id})`,
  suggestedFix: `Add edge-case guard in src/app.ts:12 (${id})`,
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

const reviewVerdictRun = (
  harness: "claude-code" | "codex" | "antigravity" | "opencode",
  modelId: string,
  payload: unknown,
  options: { readonly useTag?: boolean; readonly rawText?: string } = {},
): ReviewRunOutcome => {
  const body =
    options.rawText !== undefined
      ? options.rawText
      : options.useTag === true
        ? `<verdict>${JSON.stringify(payload)}</verdict>`
        : JSON.stringify(payload);
  const out = simulatedOutput(harness, "ok", modelId, body);
  return {
    run: { lines: out.lines, exitCode: out.exitCode, timedOut: false },
    mutated: false,
    mutatedFiles: [],
  };
};

const makeStubWorkspace = (
  overrides: Partial<WorkSession> & {
    readonly existingTip?: string;
    readonly reviewScript?: (req: AgentRunRequest, callIndex: number) => ReviewRunOutcome | Promise<ReviewRunOutcome>;
    readonly onAgent?: (req: AgentRunRequest) => void;
    readonly liveBaseTip?: () => string | null;
  } = {},
) => {
  let agentCalls = 0;
  let implementCalls = 0;
  let fixCalls = 0;
  let reviewCalls = 0;
  let checkCalls = 0;
  let currentHead = HEAD_SHA;
  let inspectedBase: { branch: string; sha: string } | undefined;
  const reviewRequests: AgentRunRequest[] = [];
  const agentRequests: AgentRunRequest[] = [];

  const session: WorkSession = {
    runAgent: async (request) => {
      agentCalls += 1;
      agentRequests.push(request);
      if (request.mode === "fix") {
        fixCalls += 1;
        currentHead = String(fixCalls + 3).repeat(40);
      } else {
        implementCalls += 1;
      }
      overrides.onAgent?.(request);
      const harness = request.assignment?.harness ?? "claude-code";
      const modelId = request.assignment?.modelId ?? "claude-opus-5-5";
      const text =
        request.mode === "fix"
          ? `F-1 — fixed — resolved in src/app.ts:12\nF-2 — fixed — resolved in src/app.ts:24\n${COMPLETE_SIGNAL}`
          : `Done.\n${COMPLETE_SIGNAL}`;
      const out = simulatedOutput(harness, "ok", modelId, text);
      return Promise.resolve({ lines: out.lines, exitCode: 0, timedOut: false });
    },
    state: async () =>
      Promise.resolve({
        head: currentHead,
        newCommits: 2 + fixCalls,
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
        baseBranch: inspectedBase?.branch ?? "main",
        baseSha: inspectedBase?.sha ?? BASE_SHA,
        headSha: currentHead,
        diffStat: " src/app.ts | 10 ++++++++++\n 1 file changed, 10 insertions(+)",
        diff: "diff --git a/src/app.ts b/src/app.ts\n+export const ok = true;\n",
        changedFiles: ["src/app.ts"],
        commitMessages: ["Add app"],
      }),
    runReview: async (request) => {
      const idx = reviewCalls;
      reviewCalls += 1;
      reviewRequests.push(request);
      if (overrides.reviewScript !== undefined) {
        return overrides.reviewScript(request, idx);
      }
      const harness = request.assignment?.harness ?? "claude-code";
      const modelId = request.assignment?.modelId ?? "claude-fable-5-2";
      return Promise.resolve(
        reviewVerdictRun(harness, modelId, {
          verdict: "approve",
          summary: "All acceptance criteria satisfied.",
          findings: [],
          priorFindings: [],
        }),
      );
    },
    checkBaseTip: async () => Promise.resolve(overrides.liveBaseTip ? overrides.liveBaseTip() : (inspectedBase?.sha ?? BASE_SHA)),
    close: async () => Promise.resolve(),
    ...overrides,
  };

  const workspace: GitWorkspace = {
    inspect: async (ticketId, base) => {
      inspectedBase = base;
      return Promise.resolve({
        ticketId,
        base,
        baseTip: base.sha,
        existing:
          overrides.existingTip === undefined
            ? null
            : {
                tip: overrides.existingTip,
                assessment: { status: "valid", record: { ticketId, branch: base.branch, sha: base.sha } },
                containsBase: true,
              },
      });
    },
    open: async () => Promise.resolve(session),
  };

  return {
    workspace,
    counts: () => ({ agentCalls, implementCalls, fixCalls, reviewCalls, checkCalls }),
    inspectedBase: () => inspectedBase,
    reviewRequests: () => reviewRequests,
    agentRequests: () => agentRequests,
  };
};

describe("delivery-engine runTicket", () => {
  it("executes preflight -> claim -> implement -> verify when stopAfterVerify is true and supports parameterised base branches", async () => {
    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      tickets: [makeSpec(), makeTicket("7")],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });
    const checkpoints = createInMemoryCheckpointStore();
    const notifier = createRecordingNotifier();
    const stub = makeStubWorkspace();

    const result = await runTicket({
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      checkpoints,
      notifier,
      clock: fixedClock("2026-12-17T10:00:00.000Z"),
      runId: "run-42",
      config: defaultConfig,
      baseOverride: { branch: "factory/issue-6", sha: STACK_BASE_SHA },
      stopAfterVerify: true,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check", repoInstructions: "Always keep core pure." },
    });

    expect(result.outcome).toBe("ready-for-review");
    if (result.outcome !== "ready-for-review") return;
    expect(result.base).toEqual({ branch: "factory/issue-6", sha: STACK_BASE_SHA });
    expect(stub.inspectedBase()).toEqual({ branch: "factory/issue-6", sha: STACK_BASE_SHA });
    expect(result.head).toBe(HEAD_SHA);
    expect(result.checkpoint?.stage).toBe("verified");
    expect(result.checkpoint?.baseBranch).toBe("factory/issue-6");
    expect(result.checkpoint?.baseSha).toBe(STACK_BASE_SHA);
    expect(result.checkpoint?.runId).toBe("run-42");
    expect(result.checkpoint?.attempt).toBe(1);
    expect(notifier.events.map((e) => e.type)).toEqual(["run-started", "ready-for-review"]);
  });

  it("refuses empty parent specs, credential ambiguity, unverified models, spoofed live preflight, and non-distinct reviewer with zero model calls", async () => {
    // 1. Empty parent spec -> zero probe & agent calls
    {
      let probes = 0;
      const tracker = createSimulatedTracker({
        scope: "example-org/example-repo",
        tickets: [makeSpec("   "), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });
      const stub = makeStubWorkspace();
      const res = await runTicket({
        repositoryId: "example-org/example-repo",
        ticketId: "7",
        mode: "simulated",
        writer: tracker.writer,
        tracker,
        workspace: stub.workspace,
        config: defaultConfig,
        preflight: {
          kind: "run",
          hostEnv: SIM_HOST_ENV,
          probe: (req) => {
            probes += 1;
            return simulatedProbeOk(req);
          },
        },
        prompt: { skills, checkCommand: "npm run check" },
      });
      expect(res.outcome).toBe("refused");
      if (res.outcome === "refused") expect(res.stage).toBe("ticket");
      expect(probes).toBe(0);
      expect(stub.counts().agentCalls).toBe(0);
      expect(tracker.writeLog).toEqual([]);
    }

    // 2. Credential ambiguity (both API key & subscription token set) -> zero probe & agent calls
    {
      let probes = 0;
      const tracker = createSimulatedTracker({
        scope: "example-org/example-repo",
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });
      const stub = makeStubWorkspace();
      const res = await runTicket({
        repositoryId: "example-org/example-repo",
        ticketId: "7",
        mode: "simulated",
        writer: tracker.writer,
        tracker,
        workspace: stub.workspace,
        config: defaultConfig,
        preflight: {
          kind: "run",
          hostEnv: {
            SANDCASTLE_CLAUDE_API_KEY: "dummy-api-key-123456",
            SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN: "dummy-oauth-token-123456",
          },
          probe: (req) => {
            probes += 1;
            return simulatedProbeOk(req);
          },
        },
        prompt: { skills, checkCommand: "npm run check" },
      });
      expect(res.outcome).toBe("refused");
      if (res.outcome === "refused") expect(res.stage).toBe("preflight");
      expect(probes).toBe(0);
      expect(stub.counts().agentCalls).toBe(0);
      expect(tracker.writeLog).toEqual([]);
    }

    // 3. Unverified model ID -> zero probe & agent calls
    {
      let probes = 0;
      const unverifiedConfig = {
        ...defaultConfig,
        roles: {
          ...defaultConfig.roles,
          implement: { ...defaultConfig.roles.implement, verified: false },
        },
      };
      const tracker = createSimulatedTracker({
        scope: "example-org/example-repo",
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });
      const stub = makeStubWorkspace();
      const res = await runTicket({
        repositoryId: "example-org/example-repo",
        ticketId: "7",
        mode: "simulated",
        writer: tracker.writer,
        tracker,
        workspace: stub.workspace,
        config: unverifiedConfig,
        preflight: {
          kind: "run",
          hostEnv: SIM_HOST_ENV,
          probe: (req) => {
            probes += 1;
            return simulatedProbeOk(req);
          },
        },
        prompt: { skills, checkCommand: "npm run check" },
      });
      expect(res.outcome).toBe("refused");
      if (res.outcome === "refused") expect(res.stage).toBe("preflight");
      expect(probes).toBe(0);
      expect(stub.counts().agentCalls).toBe(0);
    }

    // 4. Spoofed live preflight report (no trusted live proof) -> refused at authorisation with zero agent calls
    {
      const authority = createLiveProofAuthority("live-sandbox-adapter");
      const tracker = createSimulatedTracker({
        scope: "example-org/example-repo",
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });
      const liveWriter: LiveRepositoryWriter<IssueTrackerWriter> = brandLiveWriter({
        setStage: (id, stage) => tracker.setStage(id, stage),
        postHandover: (id, body) => tracker.postHandover(id, body),
        linkPullRequest: (id, pull) => tracker.linkPullRequest(id, pull),
        markDone: (id) => tracker.markDone(id),
      });
      const stub = makeStubWorkspace();

      const spoofedReport = {
        ready: true,
        mode: "live" as const,
        stage: "ready" as const,
        probeSource: "live" as const,
        roles: [
          {
            role: "implement" as const,
            assignment: defaultConfig.roles.implement,
            harness: defaultConfig.roles.implement.harness,
            modelId: defaultConfig.roles.implement.modelId,
            verified: true,
            status: "pass" as const,
          },
          {
            role: "review" as const,
            assignment: defaultConfig.roles.review,
            harness: defaultConfig.roles.review.harness,
            modelId: defaultConfig.roles.review.modelId,
            verified: true,
            status: "pass" as const,
          },
          {
            role: "fix" as const,
            assignment: defaultConfig.roles.fix,
            harness: defaultConfig.roles.fix.harness,
            modelId: defaultConfig.roles.fix.modelId,
            verified: true,
            status: "pass" as const,
          },
        ],
      };

      const res = await runTicket({
        repositoryId: "example-org/example-repo",
        ticketId: "7",
        mode: "live",
        writer: liveWriter,
        verifyLiveProof: authority.verifyPreflightProof,
        tracker,
        workspace: stub.workspace,
        config: defaultConfig,
        preflight: { kind: "report", report: spoofedReport, hostEnv: SIM_HOST_ENV },
        prompt: { skills, checkCommand: "npm run check" },
      });

      expect(res.outcome).toBe("refused");
      if (res.outcome === "refused") {
        expect(res.stage).toBe("authorisation");
        expect(res.reasons.join(" ")).toContain("proof");
      }
      expect(stub.counts().agentCalls).toBe(0);
      expect(tracker.writeLog).toEqual([]);
    }

    // 5. Simulated mode structurally refuses a live-branded writer at runtime too
    {
      const tracker = createSimulatedTracker({
        scope: "example-org/example-repo",
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });
      const liveWriter = brandLiveWriter<IssueTrackerWriter>({
        setStage: (id, stage) => tracker.setStage(id, stage),
        postHandover: (id, body) => tracker.postHandover(id, body),
        linkPullRequest: (id, pull) => tracker.linkPullRequest(id, pull),
        markDone: (id) => tracker.markDone(id),
      });
      const stub = makeStubWorkspace();

      const res = await runTicket({
        repositoryId: "example-org/example-repo",
        ticketId: "7",
        mode: "simulated",
        writer: liveWriter as unknown as ReturnType<typeof brandSimulatedWriter<IssueTrackerWriter>>,
        tracker,
        workspace: stub.workspace,
        config: defaultConfig,
        preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
        prompt: { skills, checkCommand: "npm run check" },
      });

      expect(res.outcome).toBe("refused");
      if (res.outcome === "refused") expect(res.stage).toBe("authorisation");
      expect(stub.counts().agentCalls).toBe(0);
      expect(tracker.writeLog).toEqual([]);
    }

    // 6. Runtime requireDistinctReviewer defense-in-depth rejects same underlying model even on hand-constructed config
    {
      let probes = 0;
      const sameModelConfig = {
        ...defaultConfig,
        requireDistinctReviewer: true,
        roles: {
          ...defaultConfig.roles,
          review: {
            ...defaultConfig.roles.review,
            modelId: defaultConfig.roles.implement.modelId,
            underlyingModel: defaultConfig.roles.implement.underlyingModel,
          },
        },
      };
      const tracker = createSimulatedTracker({
        scope: "example-org/example-repo",
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });
      const stub = makeStubWorkspace();
      const res = await runTicket({
        repositoryId: "example-org/example-repo",
        ticketId: "7",
        mode: "simulated",
        writer: tracker.writer,
        tracker,
        workspace: stub.workspace,
        config: sameModelConfig,
        preflight: {
          kind: "run",
          hostEnv: SIM_HOST_ENV,
          probe: (req) => {
            probes += 1;
            return simulatedProbeOk(req);
          },
        },
        prompt: { skills, checkCommand: "npm run check" },
      });
      expect(res.outcome).toBe("refused");
      if (res.outcome === "refused") {
        expect(res.stage).toBe("preflight");
        expect(res.reasons.join(" ")).toMatch(/distinct/i);
      }
      expect(probes).toBe(0);
      expect(stub.counts().agentCalls).toBe(0);
    }
  });

  it("resumes from an implemented checkpoint without re-running the implementer, and from a verified checkpoint without re-running checks", async () => {
    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      tickets: [makeSpec(), makeTicket("7")],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });
    const checkpoints = createInMemoryCheckpointStore();
    const notifier = createRecordingNotifier();

    let shouldCrashCheck = true;
    const stub1 = makeStubWorkspace({
      existingTip: BASE_SHA,
      runCheck: async () => {
        if (shouldCrashCheck) {
          shouldCrashCheck = false;
          throw new Error("simulated runner crash during verify");
        }
        return Promise.resolve({ status: "passed" });
      },
    });

    const first = await runTicket({
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub1.workspace,
      checkpoints,
      notifier,
      runId: "run-1",
      config: defaultConfig,
      stopAfterVerify: true,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });
    expect(first.outcome).toBe("blocked");
    const saved = await checkpoints.load("example-org/example-repo", "7");
    expect(saved).not.toBeNull();
    if (saved === null) return;
    await checkpoints.save({
      ...saved,
      stage: "implemented",
      headSha: HEAD_SHA,
    });
    tracker.update("7", (t) => ({ ...t, labels: t.labels.filter((l) => l !== "factory:blocked") }));

    const stub2 = makeStubWorkspace({ existingTip: HEAD_SHA });
    const second = await runTicket({
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub2.workspace,
      checkpoints,
      notifier,
      runId: "run-2",
      config: defaultConfig,
      stopAfterVerify: true,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });

    expect(second.outcome).toBe("ready-for-review");
    if (second.outcome !== "ready-for-review") return;
    expect(second.resumedFromCheckpoint).toBe(true);
    expect(stub2.counts().agentCalls).toBe(0);
    expect(stub2.counts().checkCalls).toBe(1);
    expect(second.checkpoint?.stage).toBe("verified");

    tracker.update("7", (t) => ({ ...t, labels: t.labels.filter((l) => l !== "factory:implementing") }));
    const stub3 = makeStubWorkspace({ existingTip: HEAD_SHA });
    const third = await runTicket({
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub3.workspace,
      checkpoints,
      notifier,
      runId: "run-3",
      config: defaultConfig,
      stopAfterVerify: true,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });
    expect(third.outcome).toBe("ready-for-review");
    expect(stub3.counts().agentCalls).toBe(0);
    expect(stub3.counts().checkCalls).toBe(0);
  });

  it("invokes GitHost.saveRecoveryBranch on rejected publish and includes recoveryRef in redacted handover", async () => {
    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      tickets: [makeSpec(), makeTicket("7")],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });
    const savedRecoveryCalls: { recoveryBranch: string; commitSha: string; defaultBranch: string }[] = [];
    const gitHost: GitHost = {
      saveRecoveryBranch: async (input) => {
        savedRecoveryCalls.push({
          recoveryBranch: input.recoveryBranch,
          commitSha: input.commitSha,
          defaultBranch: input.defaultBranch,
        });
        return Promise.resolve({ ok: true, recoveryRef: `refs/heads/${input.recoveryBranch}` });
      },
    };
    const stub = makeStubWorkspace({
      runAgent: async () =>
        Promise.resolve({
          lines: simulatedOutput("claude-code", "ok", "claude-opus-5-5", `${COMPLETE_SIGNAL}\n${blockedSignal("Need human input with secret dummy-claude-api-key-123456")}`).lines,
          exitCode: 0,
          timedOut: false,
        }),
      publish: async () =>
        Promise.resolve({
          status: "rejected",
          code: "history-rewritten",
          detail: "history was rewritten",
          quarantineRef: "refs/factory/quarantine/factory/issue-7/history-rewritten-abc",
        }),
    });

    const result = await runTicket({
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      gitHost,
      runId: "run-recover",
      config: defaultConfig,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });

    expect(result.outcome).toBe("blocked");
    if (result.outcome !== "blocked") return;
    expect(result.reasons.map((r) => r.code)).toContain("agent-blocked");
    expect(result.reasons.map((r) => r.code)).toContain("history-rewritten");
    expect(savedRecoveryCalls).toHaveLength(1);
    expect(savedRecoveryCalls[0]?.recoveryBranch).toContain("factory/recovery/");
    expect(savedRecoveryCalls[0]?.defaultBranch).toBe("main");
    expect(result.recoveryRef).toContain("refs/heads/factory/recovery/");

    const posted = tracker.posted("7");
    expect(posted).toHaveLength(1);
    expect(posted[0]).not.toContain("dummy-claude-api-key-123456");
    expect(posted[0]).toContain("[redacted]");
    expect(posted[0]).toContain("refs/heads/factory/recovery/");

    const handover = renderHandover(
      {
        ...result,
        check: { status: "tampered", changedFiles: ["a.ts"], exitCode: 0, detail: "tampered a.ts" },
      },
      { secrets: ["dummy-claude-api-key-123456"], labels: resolveLabelVocabulary() },
    );
    expect(handover).toContain("tampered");
  });
});

describe("delivery-engine independent review and bounded fix loop", () => {
  it("approves immediately on round 1 with native JSON schema enforcement and binds approval to exact baseSha and headSha", async () => {
    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      tickets: [makeSpec(), makeTicket("7")],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });
    const checkpoints = createInMemoryCheckpointStore();
    const notifier = createRecordingNotifier();
    const stub = makeStubWorkspace();

    const result = await runTicket({
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      checkpoints,
      notifier,
      clock: fixedClock("2026-12-17T12:00:00.000Z"),
      runId: "run-approve-r1",
      config: defaultConfig,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check", repoInstructions: "Keep core pure." },
    });

    expect(result.outcome).toBe("approved");
    if (result.outcome !== "approved") return;
    expect(result.fixCyclesRun).toBe(0);
    expect(result.review.rounds).toHaveLength(1);
    expect(result.review.remainingFindings).toEqual([]);
    expect(result.approval).toMatchObject({
      baseBranch: "main",
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      distinctReviewerVerified: true,
      approvedRound: 1,
      fixCyclesRun: 0,
    });
    expect(result.next).toBe("pr-copy");
    expect(stub.counts()).toMatchObject({ implementCalls: 1, fixCalls: 0, reviewCalls: 1, checkCalls: 1 });
    expect(stub.reviewRequests()[0]?.outputSchema).toEqual(REVIEW_VERDICT_JSON_SCHEMA);
    expect(notifier.events.map((e) => e.type)).toEqual(["run-started", "ready-for-review", "approved"]);
  });

  for (const targetFixCycles of [1, 2, 3] as const) {
    it(`approves after fix cycle ${String(targetFixCycles)} with verification re-run after every fix`, async () => {
      const tracker = createSimulatedTracker({
        scope: "example-org/example-repo",
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });

      const stub = makeStubWorkspace({
        reviewScript: (req, idx) => {
          const harness = req.assignment?.harness ?? "claude-code";
          const modelId = req.assignment?.modelId ?? "claude-fable-5-2";
          if (idx === 0) {
            return reviewVerdictRun(harness, modelId, {
              verdict: "request-changes",
              summary: "Found defect F-1.",
              findings: [makeFinding("F-1")],
              priorFindings: [],
            });
          }
          if (idx < targetFixCycles) {
            return reviewVerdictRun(harness, modelId, {
              verdict: "request-changes",
              summary: `F-1 still open after cycle ${String(idx)}.`,
              findings: [],
              priorFindings: [{ id: "F-1", status: "still-open", evidence: "Guard still missing at src/app.ts:12" }],
            });
          }
          return reviewVerdictRun(harness, modelId, {
            verdict: "approve",
            summary: "F-1 fixed with tests.",
            findings: [],
            priorFindings: [{ id: "F-1", status: "fixed", evidence: "Verified guard at src/app.ts:12" }],
          });
        },
      });

      const result = await runTicket({
        repositoryId: "example-org/example-repo",
        ticketId: "7",
        mode: "simulated",
        writer: tracker.writer,
        tracker,
        workspace: stub.workspace,
        config: defaultConfig,
        preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
        prompt: { skills, checkCommand: "npm run check" },
      });

      expect(result.outcome).toBe("approved");
      if (result.outcome !== "approved") return;
      expect(result.fixCyclesRun).toBe(targetFixCycles);
      expect(result.review.rounds).toHaveLength(targetFixCycles + 1);
      expect(stub.counts().fixCalls).toBe(targetFixCycles);
      expect(stub.counts().reviewCalls).toBe(targetFixCycles + 1);
      // Initial verify + one verify after every fix cycle!
      expect(stub.counts().checkCalls).toBe(1 + targetFixCycles);
    });
  }

  it("exhausts the default 3-cycle fix budget: always verifies and re-reviews fix 3, never runs a 4th fix, and posts clear handover", async () => {
    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      tickets: [makeSpec(), makeTicket("7")],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });

    const stub = makeStubWorkspace({
      reviewScript: (req, idx) => {
        const harness = req.assignment?.harness ?? "claude-code";
        const modelId = req.assignment?.modelId ?? "claude-fable-5-2";
        if (idx === 0) {
          return reviewVerdictRun(harness, modelId, {
            verdict: "request-changes",
            summary: "Found persistent bug.",
            findings: [makeFinding("F-1")],
            priorFindings: [],
          });
        }
        return reviewVerdictRun(harness, modelId, {
          verdict: "request-changes",
          summary: "Still unresolved.",
          findings: [],
          priorFindings: [{ id: "F-1", status: "still-open", evidence: "Bug still reproduces at src/app.ts:12" }],
        });
      },
    });

    const result = await runTicket({
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      runUrl: "https://ci.example.invalid/runs/1234",
      config: defaultConfig,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });

    expect(result.outcome).toBe("blocked");
    if (result.outcome !== "blocked") return;
    expect(result.reasons.map((r) => r.code)).toEqual(["review-exhausted"]);
    expect(result.review?.fixCyclesRun).toBe(3);
    expect(result.review?.rounds).toHaveLength(4); // round 1 + 3 re-reviews (final fix IS re-reviewed!)
    expect(stub.counts().fixCalls).toBe(3); // NEVER a 4th fix!
    expect(stub.counts().checkCalls).toBe(4); // initial + 3 fix verifications!
    expect(stub.counts().reviewCalls).toBe(4);
    expect(result.remainingFindings?.map((f) => f.id)).toEqual(["F-1"]);

    const handover = tracker.posted("7")[0] ?? "";
    expect(handover).toContain("factory/issue-7");
    expect(handover).toContain("https://ci.example.invalid/runs/1234");
    expect(handover).toContain("F-1");
    expect(handover).toContain("Remaining review findings");
  });

  it("retries malformed reviewer output up to 2 times independently of fix budget while preserving prior findings", async () => {
    // Part A: Recovers on 3rd attempt (2 malformed retries) during re-review without consuming extra fix budget.
    {
      const tracker = createSimulatedTracker({
        scope: "example-org/example-repo",
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });

      const stub = makeStubWorkspace({
        reviewScript: (req, idx) => {
          const harness = req.assignment?.harness ?? "claude-code";
          const modelId = req.assignment?.modelId ?? "claude-fable-5-2";
          if (idx === 0) {
            return reviewVerdictRun(harness, modelId, {
              verdict: "request-changes",
              summary: "Found F-1.",
              findings: [makeFinding("F-1")],
              priorFindings: [],
            });
          }
          // Re-review attempts 1 and 2 are malformed JSON:
          if (idx === 1 || idx === 2) {
            return reviewVerdictRun(harness, modelId, null, { rawText: "not valid json {{{{" });
          }
          // Re-review attempt 3 succeeds!
          return reviewVerdictRun(harness, modelId, {
            verdict: "approve",
            summary: "Fixed cleanly.",
            findings: [],
            priorFindings: [{ id: "F-1", status: "fixed", evidence: "Resolved at src/app.ts:12" }],
          });
        },
      });

      const result = await runTicket({
        repositoryId: "example-org/example-repo",
        ticketId: "7",
        mode: "simulated",
        writer: tracker.writer,
        tracker,
        workspace: stub.workspace,
        config: defaultConfig,
        preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
        prompt: { skills, checkCommand: "npm run check" },
      });

      expect(result.outcome).toBe("approved");
      if (result.outcome !== "approved") return;
      expect(result.fixCyclesRun).toBe(1);
      expect(result.review.rounds).toHaveLength(2);
      expect(result.review.rounds[1]?.parseAttempts).toBe(3);
      expect(stub.counts().fixCalls).toBe(1);
      expect(stub.counts().reviewCalls).toBe(4);
    }

    // Part B: All 3 attempts malformed on re-review -> blocks with review-malformed AND preserves prior F-1 in handover!
    {
      const tracker = createSimulatedTracker({
        scope: "example-org/example-repo",
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });

      const stub = makeStubWorkspace({
        reviewScript: (req, idx) => {
          const harness = req.assignment?.harness ?? "claude-code";
          const modelId = req.assignment?.modelId ?? "claude-fable-5-2";
          if (idx === 0) {
            return reviewVerdictRun(harness, modelId, {
              verdict: "request-changes",
              summary: "Found F-1.",
              findings: [makeFinding("F-1")],
              priorFindings: [],
            });
          }
          return reviewVerdictRun(harness, modelId, null, { rawText: "unparseable output" });
        },
      });

      const result = await runTicket({
        repositoryId: "example-org/example-repo",
        ticketId: "7",
        mode: "simulated",
        writer: tracker.writer,
        tracker,
        workspace: stub.workspace,
        config: defaultConfig,
        preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
        prompt: { skills, checkCommand: "npm run check" },
      });

      expect(result.outcome).toBe("blocked");
      if (result.outcome !== "blocked") return;
      expect(result.reasons.map((r) => r.code)).toEqual(["review-malformed"]);
      expect(result.remainingFindings?.map((f) => f.id)).toEqual(["F-1"]);
      expect(tracker.posted("7")[0]).toContain("F-1");
      expect(stub.counts().reviewCalls).toBe(4); // 1 initial + 3 attempts on re-review
    }
  });

  it("blocks approval on missing, duplicate, unknown, or evidence-free prior findings", async () => {
    const cases: readonly {
      readonly name: string;
      readonly priorFindings: readonly { readonly id: string; readonly status: string; readonly evidence: string }[];
      readonly expectedIssueCode: string;
    }[] = [
      {
        name: "missing prior finding",
        priorFindings: [{ id: "F-1", status: "fixed", evidence: "Fixed at src/app.ts:12" }],
        expectedIssueCode: "missing-prior-id",
      },
      {
        name: "duplicate prior finding",
        priorFindings: [
          { id: "F-1", status: "fixed", evidence: "Fixed at src/app.ts:12" },
          { id: "F-1", status: "fixed", evidence: "Duplicate entry" },
        ],
        expectedIssueCode: "duplicate-prior-id",
      },
      {
        name: "unknown prior finding",
        priorFindings: [
          { id: "F-1", status: "fixed", evidence: "Fixed at src/app.ts:12" },
          { id: "F-2", status: "fixed", evidence: "Fixed at src/app.ts:24" },
          { id: "F-999", status: "fixed", evidence: "Hallucinated finding" },
        ],
        expectedIssueCode: "unknown-prior-id",
      },
      {
        name: "evidence-free fixed claim",
        priorFindings: [
          { id: "F-1", status: "fixed", evidence: "" },
          { id: "F-2", status: "fixed", evidence: "Fixed at src/app.ts:24" },
        ],
        expectedIssueCode: "missing-evidence",
      },
      {
        name: "evidence-free withdrawal",
        priorFindings: [
          { id: "F-1", status: "withdrawn", evidence: "   " },
          { id: "F-2", status: "fixed", evidence: "Fixed at src/app.ts:24" },
        ],
        expectedIssueCode: "missing-evidence",
      },
    ];

    for (const testCase of cases) {
      const tracker = createSimulatedTracker({
        scope: "example-org/example-repo",
        tickets: [makeSpec(), makeTicket("7")],
        defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      });

      const stub = makeStubWorkspace({
        reviewScript: (req, idx) => {
          const harness = req.assignment?.harness ?? "claude-code";
          const modelId = req.assignment?.modelId ?? "claude-fable-5-2";
          if (idx === 0) {
            return reviewVerdictRun(harness, modelId, {
              verdict: "request-changes",
              summary: "Found two issues.",
              findings: [makeFinding("F-1"), makeFinding("F-2")],
              priorFindings: [],
            });
          }
          // Reviewer attempts to approve despite accounting error!
          return reviewVerdictRun(harness, modelId, {
            verdict: "approve",
            summary: `Attempting invalid approval (${testCase.name})`,
            findings: [],
            priorFindings: testCase.priorFindings,
          });
        },
      });

      const configOneFix = parseRunnerConfig({ schemaVersion: 1, maxFixCycles: 1 });
      if (!configOneFix.ok) throw new Error("unexpected config error");

      const result = await runTicket({
        repositoryId: "example-org/example-repo",
        ticketId: "7",
        mode: "simulated",
        writer: tracker.writer,
        tracker,
        workspace: stub.workspace,
        config: configOneFix.config,
        preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
        prompt: { skills, checkCommand: "npm run check" },
      });

      expect(result.outcome, testCase.name).toBe("blocked");
      if (result.outcome !== "blocked") continue;
      expect(result.review?.rounds[1]?.accountingIssues.map((i) => i.code), testCase.name).toContain(
        testCase.expectedIssueCode,
      );
    }
  });

  it("immediately rejects reviewer attempts to mutate the read-only checkout without retrying", async () => {
    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      tickets: [makeSpec(), makeTicket("7")],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });

    const stub = makeStubWorkspace({
      reviewScript: (req) => {
        const harness = req.assignment?.harness ?? "claude-code";
        const modelId = req.assignment?.modelId ?? "claude-fable-5-2";
        const out = simulatedOutput(
          harness,
          "ok",
          modelId,
          JSON.stringify({ verdict: "approve", summary: "Approved after editing file!", findings: [], priorFindings: [] }),
        );
        return {
          run: { lines: out.lines, exitCode: 0, timedOut: false },
          mutated: true,
          mutatedFiles: ["src/app.ts"],
          mutationDetail: "independent reviewer mutated its read-only checkout: modified or added files: src/app.ts",
        };
      },
    });

    const result = await runTicket({
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      config: defaultConfig,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });

    expect(result.outcome).toBe("blocked");
    if (result.outcome !== "blocked") return;
    expect(result.reasons.map((r) => r.code)).toEqual(["reviewer-mutated-branch"]);
    expect(stub.counts().reviewCalls).toBe(1); // Fail-closed immediately, zero retries!
  });

  it("invalidates review approval when parent/base branch moves during review (base-drift)", async () => {
    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      tickets: [makeSpec(), makeTicket("7")],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });

    let baseChecks = 0;
    const stub = makeStubWorkspace({
      liveBaseTip: () => {
        baseChecks += 1;
        // Before review starts base is intact; before approval is sealed parent moved!
        return baseChecks === 1 ? BASE_SHA : MOVED_BASE_SHA;
      },
    });

    const result = await runTicket({
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      config: defaultConfig,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });

    expect(result.outcome).toBe("blocked");
    if (result.outcome !== "blocked") return;
    expect(result.reasons.map((r) => r.code)).toEqual(["base-drift"]);
  });

  it("executes mixed-harness runs (Codex/OpenCode implementer + Antigravity/Claude reviewer) with isolated per-role credentials", async () => {
    const mixedParsed = parseRunnerConfig({
      schemaVersion: 1,
      verifiedCapabilities: { requireVerifiedModels: false },
      roles: {
        implement: { preset: "codex-sol" },
        fix: { preset: "opencode-deepseek" },
        review: { preset: "antigravity-neon" },
      },
    });
    if (!mixedParsed.ok) throw new Error(`unexpected config issues: ${mixedParsed.issues.map((i) => i.message).join("; ")}`);

    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      tickets: [makeSpec(), makeTicket("7")],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });

    const stub = makeStubWorkspace({
      reviewScript: (req, idx) => {
        if (idx === 0) {
          return reviewVerdictRun("antigravity", "gemini-4-neon", {
            verdict: "request-changes",
            summary: "Needs fix F-1.",
            findings: [makeFinding("F-1")],
            priorFindings: [],
          });
        }
        return reviewVerdictRun("antigravity", "gemini-4-neon", {
          verdict: "approve",
          summary: "Resolved.",
          findings: [],
          priorFindings: [{ id: "F-1", status: "fixed", evidence: "Fixed at src/app.ts:12" }],
        });
      },
    });

    const result = await runTicket({
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub.workspace,
      config: mixedParsed.config,
      preflight: {
        kind: "run",
        hostEnv: {
          SANDCASTLE_CODEX_API_KEY: "dummy-codex-key-123456",
          SANDCASTLE_OPENROUTER_API_KEY: "dummy-openrouter-key-123456",
          SANDCASTLE_ANTIGRAVITY_API_KEY: "dummy-gemini-key-123456",
        },
        probe: simulatedProbeOk,
      },
      prompt: { skills, checkCommand: "npm run check" },
    });

    expect(result.outcome).toBe("approved");
    if (result.outcome !== "approved") return;
    expect(result.approval.implementerHarness).toBe("codex");
    expect(result.approval.reviewerHarness).toBe("antigravity");
    expect(result.approval.distinctReviewerVerified).toBe(true);

    // Verify each role received ONLY its own harness container credential!
    const implementReq = stub.agentRequests().find((r) => r.mode === "implement");
    const fixReq = stub.agentRequests().find((r) => r.mode === "fix");
    const reviewReq = stub.reviewRequests()[0];
    expect(Object.keys(implementReq?.env ?? {})).toEqual(["CODEX_API_KEY"]);
    expect(Object.keys(fixReq?.env ?? {})).toEqual(["OPENROUTER_API_KEY"]);
    expect(Object.keys(reviewReq?.env ?? {})).toEqual(["GEMINI_API_KEY"]);
    expect(reviewReq?.outputSchema).toEqual(REVIEW_VERDICT_JSON_SCHEMA);
  });

  it("persists checkpoints across review/fix rounds and resumes mid-loop without re-running implement or round-1 review", async () => {
    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      tickets: [makeSpec(), makeTicket("7")],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });
    const checkpoints = createInMemoryCheckpointStore();

    // Run 1: implement passes, round-1 review raises F-1, then crashes when fix cycle 1 runs!
    const stub1 = makeStubWorkspace({
      existingTip: BASE_SHA,
      runAgent: async (request) => {
        if (request.mode === "fix") {
          throw new Error("simulated crash before fix cycle 1");
        }
        const out = simulatedOutput("claude-code", "ok", "claude-opus-5-5", `Done.\n${COMPLETE_SIGNAL}`);
        return Promise.resolve({ lines: out.lines, exitCode: 0, timedOut: false });
      },
      reviewScript: (req) =>
        reviewVerdictRun(req.assignment?.harness ?? "claude-code", req.assignment?.modelId ?? "claude-fable-5-2", {
          verdict: "request-changes",
          summary: "Found F-1.",
          findings: [makeFinding("F-1")],
          priorFindings: [],
        }),
    });

    const first = await runTicket({
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub1.workspace,
      checkpoints,
      runId: "run-crash-mid-review",
      config: defaultConfig,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });
    expect(first.outcome).toBe("blocked");
    const cp = await checkpoints.load("example-org/example-repo", "7");
    expect(cp?.stage).toBe("reviewed");
    expect(cp?.reviewState?.outstandingFindings.map((f) => f.id)).toEqual(["F-1"]);

    // Hand back ticket and resume!
    tracker.update("7", (t) => ({ ...t, labels: t.labels.filter((l) => l !== "factory:blocked") }));
    const stub2 = makeStubWorkspace({
      existingTip: HEAD_SHA,
      reviewScript: (req) =>
        reviewVerdictRun(req.assignment?.harness ?? "claude-code", req.assignment?.modelId ?? "claude-fable-5-2", {
          verdict: "approve",
          summary: "F-1 fixed after resume.",
          findings: [],
          priorFindings: [{ id: "F-1", status: "fixed", evidence: "Fixed at src/app.ts:12" }],
        }),
    });

    const second = await runTicket({
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      mode: "simulated",
      writer: tracker.writer,
      tracker,
      workspace: stub2.workspace,
      checkpoints,
      runId: "run-resume-fix",
      config: defaultConfig,
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });

    expect(second.outcome).toBe("approved");
    if (second.outcome !== "approved") return;
    expect(second.resumedFromCheckpoint).toBe(true);
    expect(second.fixCyclesRun).toBe(1);
    // Did NOT re-run implement or round-1 review! Only ran fix-1 + verify + re-review-1!
    expect(stub2.counts().implementCalls).toBe(0);
    expect(stub2.counts().fixCalls).toBe(1);
    expect(stub2.counts().checkCalls).toBe(1);
    expect(stub2.counts().reviewCalls).toBe(1);
  });
});
