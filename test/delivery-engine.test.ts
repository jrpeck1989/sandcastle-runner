import { describe, expect, it } from "vitest";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import { createInMemoryCheckpointStore } from "../src/core/checkpoint.ts";
import {
  brandLiveWriter,
  brandSimulatedWriter,
  type LiveRepositoryWriter,
} from "../src/core/claim-gate.ts";
import { runTicket } from "../src/core/delivery-engine.ts";
import { createRecordingNotifier, fixedClock, type GitHost } from "../src/core/engine-ports.ts";
import type { GitWorkspace, WorkSession } from "../src/core/git-workspace-port.ts";
import { renderHandover } from "../src/core/implement-handover.ts";
import { COMPLETE_SIGNAL, blockedSignal } from "../src/core/implement-outcome.ts";
import { resolveLabelVocabulary, type IssueTrackerWriter, type TrackedTicket } from "../src/core/issue-tracker.ts";
import { createLiveProofAuthority } from "../src/core/live-proof.ts";
import { PROBE_ANSWER } from "../src/core/probe-prompt.ts";
import { simulatedOutput, SIMULATION_REPORT } from "../src/core/simulated-clients.ts";
import { createSimulatedTracker } from "../src/core/simulated-tracker.ts";
import { loadBundledSkills } from "../src/adapters/skills-loader.ts";

const BASE_SHA = "1".repeat(40);
const STACK_BASE_SHA = "2".repeat(40);
const HEAD_SHA = "3".repeat(40);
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

const makeStubWorkspace = (overrides: Partial<WorkSession> & { readonly existingTip?: string } = {}) => {
  let agentCalls = 0;
  let checkCalls = 0;
  let inspectedBase: { branch: string; sha: string } | undefined;

  const session: WorkSession = {
    runAgent: async () => {
      agentCalls += 1;
      const out = simulatedOutput("claude-code", "ok", "claude-opus-5-5", `Done.\n${COMPLETE_SIGNAL}`);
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
    close: async () => Promise.resolve(),
    ...overrides,
  };

  const workspace: GitWorkspace = {
    inspect: async (issue, base) => {
      inspectedBase = base;
      return Promise.resolve({
        issue,
        base,
        baseTip: base.sha,
        existing:
          overrides.existingTip === undefined
            ? null
            : {
                tip: overrides.existingTip,
                assessment: { status: "valid", record: { issue, branch: base.branch, sha: base.sha } },
                containsBase: true,
              },
      });
    },
    open: async () => Promise.resolve(session),
  };

  return {
    workspace,
    counts: () => ({ agentCalls, checkCalls }),
    inspectedBase: () => inspectedBase,
  };
};

describe("delivery-engine runTicket", () => {
  it("executes preflight -> claim -> implement -> verify and supports parameterised base branches", async () => {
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

  it("refuses empty parent specs, credential ambiguity, unverified models, and spoofed live preflight with zero model calls", async () => {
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
      });
      const stub = makeStubWorkspace();

      const res = await runTicket({
        repositoryId: "example-org/example-repo",
        ticketId: "7",
        mode: "simulated",
        // Intentional cast to prove runtime structural enforcement.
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
  });

  it("resumes from an implemented checkpoint without re-running the implementer, and from a verified checkpoint without re-running checks", async () => {
    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      tickets: [makeSpec(), makeTicket("7")],
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
    });
    const checkpoints = createInMemoryCheckpointStore();
    const notifier = createRecordingNotifier();

    // Run 1 crashes during check after implementation checkpoint is persisted.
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
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });
    expect(first.outcome).toBe("blocked");
    // Simulate a hard crash that left the "implemented" checkpoint intact (before catch overwrote it):
    const saved = await checkpoints.load("example-org/example-repo", "7");
    expect(saved).not.toBeNull();
    if (saved === null) return;
    await checkpoints.save({
      ...saved,
      stage: "implemented",
      headSha: HEAD_SHA,
    });
    // Hand back the ticket so Run 2 can resume.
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
      preflight: { kind: "run", hostEnv: SIM_HOST_ENV, probe: simulatedProbeOk },
      prompt: { skills, checkCommand: "npm run check" },
    });

    expect(second.outcome).toBe("ready-for-review");
    if (second.outcome !== "ready-for-review") return;
    expect(second.resumedFromCheckpoint).toBe(true);
    // Agent did NOT re-run; only verify ran!
    expect(stub2.counts().agentCalls).toBe(0);
    expect(stub2.counts().checkCalls).toBe(1);
    expect(second.checkpoint?.stage).toBe("verified");

    // Run 3 with the verified checkpoint already matching remote head skips both agent and checks!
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

    // Also verify renderHandover directly handles tampered checks cleanly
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
