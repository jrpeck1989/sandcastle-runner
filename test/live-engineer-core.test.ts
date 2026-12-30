import { describe, expect, it } from "vitest";
import {
  DELIVERY_PLAN_SCHEMA_VERSION,
  parseTicketContext,
  type TicketContextRecord,
} from "../src/core/action-stages.ts";
import { createInMemoryCheckpointStore } from "../src/core/checkpoint.ts";
import { brandSimulatedWriter } from "../src/core/claim-gate.ts";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import { runTicket, type BlockedResult, type RefusedResult } from "../src/core/delivery-engine.ts";
import { engineerFailureKind } from "../src/core/engineer-failure.ts";
import type { GitWorkspace, WorkSession } from "../src/core/git-workspace-port.ts";
import type { BlockCode } from "../src/core/implement-outcome.ts";
import { runPreflight, type PreflightStage, type ProbeFn } from "../src/core/preflight.ts";
import { PROBE_ANSWER } from "../src/core/probe-prompt.ts";
import { createSimulatedTracker } from "../src/core/simulated-tracker.ts";
import { SIMULATION_REPORT, simulatedOutput } from "../src/core/simulated-clients.ts";
import { loadBundledSkills } from "../src/adapters/skills-loader.ts";

const BASE_SHA = "a".repeat(40);
const HEAD_1 = "b".repeat(40);
const HEAD_2 = "c".repeat(40);

const makeMultiProviderConfig = (prCopyMode: "llm" | "deterministic" = "llm") => {
  const parsed = parseRunnerConfig({
    schemaVersion: 1,
    prCopyMode,
    checks: { command: "npm test" },
    verifiedCapabilities: { requireVerifiedModels: false },
    roles: {
      implement: { preset: "opencode-deepseek" },
      review: { preset: "claude-fable" },
      fix: { preset: "opencode-deepseek" },
      ...(prCopyMode === "llm" ? { "pr-writer": { preset: "codex-luna" } } : {}),
    },
  });
  if (!parsed.ok) throw new Error(parsed.issues.map((i) => i.message).join("; "));
  return parsed.config;
};

const makeSimProbe = (): ProbeFn => (request) => {
  const out = simulatedOutput(request.assignment.harness, "ok", request.assignment.modelId, PROBE_ANSWER);
  const report = JSON.stringify({
    type: SIMULATION_REPORT,
    harness: request.assignment.harness,
    promptBytes: Buffer.byteLength(request.prompt.replace(/\n+$/, ""), "utf8"),
    promptRole: request.prompt.includes(`Role: ${request.assignment.role}`) ? "yes" : "no",
    repoInstructions: "yes",
    visibleSecretNames: Object.keys(request.env).sort().join(","),
  });
  return Promise.resolve({
    lines: [report, ...out.lines],
    exitCode: out.exitCode,
    timedOut: false,
  });
};

describe("TicketContextRecord parsing", () => {
  it("round-trips a valid ticket context record and rejects malformed records", () => {
    const record: TicketContextRecord = {
      schemaVersion: DELIVERY_PLAN_SCHEMA_VERSION,
      ticket: {
        id: "19",
        displayId: "#19",
        title: "Run live delivery in Engineer",
        body: "Implement live Engineer.",
        url: "https://github.com/example-org/example-repo/issues/19",
        state: "open",
        labels: ["ready-for-agent"],
        parentId: "1",
      },
      comments: [
        {
          id: "c1",
          author: "maintainer",
          authorIsBot: false,
          association: "OWNER",
          body: "Review bundle ancestry closely.",
          createdAt: "2026-12-18T00:00:00Z",
        },
      ],
      parent: {
        id: "1",
        displayId: "#1",
        title: "Spec v1",
        body: "Parent spec constraints.",
      },
      defaultBranch: { name: "main", sha: BASE_SHA },
    };

    const parsed = parseTicketContext(JSON.parse(JSON.stringify(record)) as unknown);
    expect(parsed).toEqual({ ok: true, context: record });

    expect(parseTicketContext({ ...record, schemaVersion: 99 }).ok).toBe(false);
    expect(parseTicketContext({ ...record, defaultBranch: { name: "main", sha: "bad" } }).ok).toBe(false);
    expect(parseTicketContext({ ...record, ticket: { ...record.ticket, title: "" } }).ok).toBe(false);
  });
});

describe("role-scoped preflight", () => {
  it("preflights only the requested role using only that role's provider credential", async () => {
    const config = makeMultiProviderConfig("llm");
    const probedRoles: string[] = [];
    const probe: ProbeFn = async (request) => {
      probedRoles.push(request.assignment.role);
      return makeSimProbe()(request);
    };

    // Only OpenRouter key is present — Claude and Codex keys are absent!
    const report = await runPreflight({
      mode: "simulated",
      config,
      roles: ["implement"],
      hostEnv: { SANDCASTLE_OPENROUTER_API_KEY: "dummy-openrouter" },
      probe,
    });

    expect(report.ready).toBe(true);
    expect(probedRoles).toEqual(["implement"]);
    expect(report.roles.map((r) => r.role)).toEqual(["implement"]);
  });
});

describe("engineerFailureKind", () => {
  const refusedAt = (stage?: PreflightStage): RefusedResult => ({
    outcome: "refused",
    ticketId: "7",
    displayId: "#7",
    stage: "preflight",
    reasons: ["free text that must never reach the output"],
    ...(stage === undefined ? {} : { preflight: { ready: stage === "ready", mode: "live", stage, roles: [], probeSource: "unknown" } }),
  });
  const blockedBy = (...codes: BlockCode[]): BlockedResult => ({
    outcome: "blocked",
    ticketId: "7",
    displayId: "#7",
    branch: "factory/issue-7",
    base: null,
    head: null,
    published: "not-attempted",
    resumed: false,
    newCommits: 0,
    check: null,
    reasons: codes.map((code) => ({ code, detail: "free text that must never reach the output" })),
    handover: { labelled: true, commented: true, failures: [] },
  });

  it.each(["selection", "model-ids", "access", "probe"] as const)("names the preflight stage that refused: %s", (stage) => {
    expect(engineerFailureKind(refusedAt(stage))).toBe(`preflight-${stage}`);
  });

  it("calls every refusal outside preflight plain failed", () => {
    expect(engineerFailureKind(refusedAt())).toBe("failed");
    expect(engineerFailureKind({ ...refusedAt("ready"), stage: "eligibility" })).toBe("failed");
  });

  it.each([
    ["check-failed", ["checks-failed"]],
    ["check-failed", ["checks-tampered"]],
    ["check-failed", ["agent-blocked", "checks-failed"]],
    ["review-rejected", ["review-exhausted"]],
    ["review-rejected", ["change-request-exhausted"]],
    ["blocked", ["agent-blocked"]],
    ["blocked", ["review-exhausted", "review-error"]],
  ] as const)("reports %s for a run blocked by %j", (kind, codes) => {
    expect(engineerFailureKind(blockedBy(...codes))).toBe(kind);
  });

  it("is empty for a run that did not fail", () => {
    expect(
      engineerFailureKind({
        outcome: "ready-for-review",
        ticketId: "7",
        displayId: "#7",
        branch: "factory/issue-7",
        base: { branch: "main", sha: BASE_SHA },
        head: HEAD_1,
        resumed: false,
        resumedFromCheckpoint: false,
        newCommits: 1,
        next: "independent-review",
      }),
    ).toBe("");
  });
});

describe("role-scoped delivery engine (provider-separated workflow)", () => {
  it("chains implement -> review (needs-fix) -> fix -> rereview (approved) -> pr-writer with single-provider credentials per stage", async () => {
    const config = makeMultiProviderConfig("llm");
    const checkpoints = createInMemoryCheckpointStore();
    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      tickets: [
        {
          id: "7",
          displayId: "#7",
          title: "Add greeting script",
          body: "Create greeting.sh printing hello.",
          state: "open",
          labels: ["ready-for-agent", "factory:run"],
          parentId: null,
          subIssueCount: 0,
          blockedBy: { status: "loaded", items: [] },
          blocking: { status: "loaded", items: [] },
        },
      ],
    });
    const skills = loadBundledSkills();

    let remoteTip: string | null = null;
    let reviewCallCount = 0;
    const executedAgents: { readonly mode: string; readonly envKeys: readonly string[] }[] = [];

    const workspace: GitWorkspace = {
      inspect: (ticketId, base) =>
        Promise.resolve({
          ticketId,
          base,
          baseTip: BASE_SHA,
          existing:
            remoteTip === null
              ? null
              : {
                  tip: remoteTip,
                  assessment: {
                    status: "valid",
                    record: { ticketId, branch: base.branch, sha: base.sha },
                  },
                  containsBase: true,
                },
        }),
      open: (plan): Promise<WorkSession> => {
        let head = plan.kind === "resume" ? plan.tip : BASE_SHA;
        let newCommits = 0;
        return Promise.resolve({
          runAgent: (request) => {
            executedAgents.push({ mode: request.mode ?? "implement", envKeys: Object.keys(request.env ?? {}).sort() });
            if (request.mode === "fix") {
              head = HEAD_2;
              newCommits = 2;
              const out = simulatedOutput("opencode", "ok", config.roles.fix.modelId, "Fixed F-1.\n<promise>COMPLETE</promise>");
              return Promise.resolve({ lines: out.lines, exitCode: out.exitCode, timedOut: false });
            }
            head = HEAD_1;
            newCommits = 1;
            const out = simulatedOutput("opencode", "ok", config.roles.implement.modelId, "Implemented.\n<promise>COMPLETE</promise>");
            return Promise.resolve({ lines: out.lines, exitCode: out.exitCode, timedOut: false });
          },
          state: () =>
            Promise.resolve({
              head,
              newCommits,
              differsFromBase: head !== BASE_SHA,
              uncommitted: [],
              branchStatus: "ok",
            }),
          runCheck: () => Promise.resolve({ status: "passed" }),
          publish: () => {
            remoteTip = head;
            return Promise.resolve({ status: "pushed", head });
          },
          diffAgainstBase: () =>
            Promise.resolve({
              baseBranch: "main",
              baseSha: BASE_SHA,
              headSha: head,
              diffStat: " greeting.sh | 2 ++",
              diff: "+echo hello",
              changedFiles: ["greeting.sh"],
              commitMessages: ["Add greeting.sh"],
            }),
          runReview: (request) => {
            executedAgents.push({ mode: request.mode ?? "review", envKeys: Object.keys(request.env ?? {}).sort() });
            if (request.mode === "pr-writer") {
              const payload = {
                title: "Add greeting script (#7)",
                body: [
                  "## Why",
                  "",
                  "Needed a greeting script. Ref: #7.",
                  "",
                  "## What shipped",
                  "",
                  "- Added greeting.sh.",
                  "",
                  "## Checks",
                  "",
                  "- Not checked: manual run.",
                  "",
                  "## Test it yourself",
                  "",
                  "About 1 minute.",
                  "",
                  "### Command line",
                  "",
                  "1. sh greeting.sh (Not run by the author)",
                  "   Expect: prints hello.",
                  "",
                  "## Decisions needed",
                  "",
                  "None.",
                  "",
                  "## Risk",
                  "",
                  "**Door:** two-way. **Blast radius:** new script only.",
                ].join("\n"),
              };
              const prModel = config.roles["pr-writer"]?.modelId ?? "gpt-5.3-codex";
              const out = simulatedOutput("codex", "ok", prModel, JSON.stringify(payload));
              return Promise.resolve({
                run: { lines: out.lines, exitCode: out.exitCode, timedOut: false },
                mutated: false,
                mutatedFiles: [],
              });
            }
            reviewCallCount += 1;
            const verdict =
              reviewCallCount === 1
                ? {
                    verdict: "request-changes",
                    summary: "Add newline check.",
                    findings: [
                      {
                        id: "F-1",
                        axis: "correctness",
                        severity: "major",
                        file: "greeting.sh",
                        line: 1,
                        summary: "Missing executable check",
                        evidence: "greeting.sh has no test",
                        suggestedFix: "Add test coverage",
                      },
                    ],
                    priorFindings: [],
                  }
                : {
                    verdict: "approve",
                    summary: "All findings addressed.",
                    findings: [],
                    priorFindings: [{ id: "F-1", status: "fixed", evidence: "Verified in commit" }],
                  };
            return Promise.resolve({
              run: {
                lines: [
                  JSON.stringify({
                    type: "result",
                    subtype: "success",
                    is_error: false,
                    structured_output: verdict,
                    result: JSON.stringify(verdict),
                  }),
                ],
                exitCode: 0,
                timedOut: false,
              },
              mutated: false,
              mutatedFiles: [],
            });
          },
          checkBaseTip: () => Promise.resolve(BASE_SHA),
          close: () => Promise.resolve(),
        });
      },
    };

    const baseDeps = {
      mode: "simulated" as const,
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      config,
      tracker,
      writer: brandSimulatedWriter(tracker),
      workspace,
      checkpoints,
      prompt: { skills, checkCommand: "npm test" },
      selectTicket: (snapshot: Awaited<ReturnType<typeof tracker.readQueueSnapshot>>, ticketId: string) => {
        const ticket = snapshot.tickets.find((t) => t.id === ticketId);
        if (ticket === undefined) return { ok: false as const, reason: "missing" };
        return { ok: true as const, ticket, base: { branch: "main", sha: BASE_SHA } };
      },
    };

    // 1. Implement job — holds ONLY OpenRouter key
    const implRes = await runTicket({
      ...baseDeps,
      roleScope: "implement",
      preflight: { kind: "run", hostEnv: { SANDCASTLE_OPENROUTER_API_KEY: "dummy-or" }, probe: makeSimProbe() },
    });
    expect(implRes.outcome).toBe("ready-for-review");
    expect(remoteTip).toBe(HEAD_1);

    // 2. First review job — holds ONLY Claude key; requests changes -> returns needs-fix
    const rev1Res = await runTicket({
      ...baseDeps,
      roleScope: "review",
      preflight: { kind: "run", hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "dummy-claude" }, probe: makeSimProbe() },
    });
    expect(rev1Res.outcome).toBe("needs-fix");
    if (rev1Res.outcome !== "needs-fix") return;
    expect(rev1Res.remainingFindings.map((f) => f.id)).toEqual(["F-1"]);

    // 3. Fix job — holds ONLY OpenRouter key; fixes F-1 and stops after verify
    const fixRes = await runTicket({
      ...baseDeps,
      roleScope: "fix",
      preflight: { kind: "run", hostEnv: { SANDCASTLE_OPENROUTER_API_KEY: "dummy-or" }, probe: makeSimProbe() },
    });
    expect(fixRes.outcome).toBe("ready-for-review");
    expect(remoteTip).toBe(HEAD_2);

    // 4. Re-review job — holds ONLY Claude key; approves -> stops at reviewed (LLM pr-writer runs next)
    const rev2Res = await runTicket({
      ...baseDeps,
      roleScope: "review",
      preflight: { kind: "run", hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "dummy-claude" }, probe: makeSimProbe() },
    });
    expect(rev2Res.outcome).toBe("approved");
    if (rev2Res.outcome !== "approved") return;
    expect(rev2Res.next).toBe("pr-copy");
    expect(rev2Res.checkpoint?.stage).toBe("reviewed");

    // 5. PR-writer job — holds ONLY Codex key; writes PR copy and saves pr-copied checkpoint
    const prRes = await runTicket({
      ...baseDeps,
      roleScope: "pr-writer",
      stopAfterPrCopy: true,
      preflight: { kind: "run", hostEnv: { SANDCASTLE_CODEX_API_KEY: "dummy-codex" }, probe: makeSimProbe() },
    });
    expect(prRes.outcome).toBe("approved");
    if (prRes.outcome !== "approved") return;
    expect(prRes.next).toBe("publish");
    expect(prRes.checkpoint?.stage).toBe("pr-copied");
    expect(prRes.prCopy?.title).toBe("Add greeting script (#7)");

    // Verify strict single-provider container env across every invocation
    expect(executedAgents).toEqual([
      { mode: "implement", envKeys: ["OPENROUTER_API_KEY"] },
      { mode: "review", envKeys: ["ANTHROPIC_API_KEY"] },
      { mode: "fix", envKeys: ["OPENROUTER_API_KEY"] },
      { mode: "review", envKeys: ["ANTHROPIC_API_KEY"] },
      { mode: "pr-writer", envKeys: ["CODEX_API_KEY"] },
    ]);
  });

  it("generates deterministic PR copy inside review scope when prCopyMode is deterministic", async () => {
    const config = makeMultiProviderConfig("deterministic");
    const checkpoints = createInMemoryCheckpointStore();
    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      tickets: [
        {
          id: "7",
          displayId: "#7",
          title: "Add greeting script",
          body: "Create greeting.sh printing hello.",
          state: "open",
          labels: ["ready-for-agent"],
          parentId: null,
          subIssueCount: 0,
          blockedBy: { status: "loaded", items: [] },
          blocking: { status: "loaded", items: [] },
        },
      ],
    });
    const skills = loadBundledSkills();
    let remoteTip: string | null = null;
    const workspace: GitWorkspace = {
      inspect: (ticketId, base) =>
        Promise.resolve({
          ticketId,
          base,
          baseTip: BASE_SHA,
          existing:
            remoteTip === null
              ? null
              : { tip: remoteTip, assessment: { status: "valid", record: { ticketId, branch: base.branch, sha: base.sha } }, containsBase: true },
        }),
      open: (plan): Promise<WorkSession> => {
        let head = plan.kind === "resume" ? plan.tip : BASE_SHA;
        return Promise.resolve({
          runAgent: () => {
            head = HEAD_1;
            const out = simulatedOutput("opencode", "ok", config.roles.implement.modelId, "<promise>COMPLETE</promise>");
            return Promise.resolve({ lines: out.lines, exitCode: out.exitCode, timedOut: false });
          },
          state: () => Promise.resolve({ head, newCommits: 1, differsFromBase: true, uncommitted: [], branchStatus: "ok" }),
          runCheck: () => Promise.resolve({ status: "passed" }),
          publish: () => {
            remoteTip = head;
            return Promise.resolve({ status: "pushed", head });
          },
          diffAgainstBase: () =>
            Promise.resolve({
              baseBranch: "main",
              baseSha: BASE_SHA,
              headSha: head,
              diffStat: " greeting.sh | 1 +",
              diff: "+echo hi",
              changedFiles: ["greeting.sh"],
              commitMessages: ["Add greeting.sh"],
            }),
          runReview: () =>
            Promise.resolve({
              run: {
                lines: [
                  JSON.stringify({
                    type: "result",
                    subtype: "success",
                    is_error: false,
                    structured_output: { verdict: "approve", summary: "Looks good.", findings: [], priorFindings: [] },
                    result: JSON.stringify({ verdict: "approve", summary: "Looks good.", findings: [], priorFindings: [] }),
                  }),
                ],
                exitCode: 0,
                timedOut: false,
              },
              mutated: false,
              mutatedFiles: [],
            }),
          checkBaseTip: () => Promise.resolve(BASE_SHA),
          close: () => Promise.resolve(),
        });
      },
    };
    const baseDeps = {
      mode: "simulated" as const,
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      config,
      tracker,
      writer: brandSimulatedWriter(tracker),
      workspace,
      checkpoints,
      prompt: { skills, checkCommand: "npm test" },
      selectTicket: (snapshot: Awaited<ReturnType<typeof tracker.readQueueSnapshot>>, ticketId: string) => {
        const ticket = snapshot.tickets.find((t) => t.id === ticketId);
        if (ticket === undefined) return { ok: false as const, reason: "missing" };
        return { ok: true as const, ticket, base: { branch: "main", sha: BASE_SHA } };
      },
    };

    const implRes = await runTicket({
      ...baseDeps,
      roleScope: "implement",
      preflight: { kind: "run", hostEnv: { SANDCASTLE_OPENROUTER_API_KEY: "dummy-or" }, probe: makeSimProbe() },
    });
    expect(implRes.outcome).toBe("ready-for-review");

    const revRes = await runTicket({
      ...baseDeps,
      roleScope: "review",
      stopAfterPrCopy: true,
      preflight: { kind: "run", hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "dummy-claude" }, probe: makeSimProbe() },
    });
    expect(revRes.outcome).toBe("approved");
    if (revRes.outcome !== "approved") return;
    expect(revRes.next).toBe("publish");
    expect(revRes.checkpoint?.stage).toBe("pr-copied");
    expect(revRes.checkpoint?.prCopyState?.mode).toBe("deterministic");
  });

  it("fails closed when review scope runs without a verified/fixed checkpoint or when rereview rejects after fix", async () => {
    const config = makeMultiProviderConfig("deterministic");
    const checkpoints = createInMemoryCheckpointStore();
    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      tickets: [
        {
          id: "7",
          displayId: "#7",
          title: "Add greeting script",
          body: "Create greeting.sh printing hello.",
          state: "open",
          labels: ["ready-for-agent"],
          parentId: null,
          subIssueCount: 0,
          blockedBy: { status: "loaded", items: [] },
          blocking: { status: "loaded", items: [] },
        },
      ],
    });
    const skills = loadBundledSkills();
    const workspace: GitWorkspace = {
      inspect: (ticketId, base) => Promise.resolve({ ticketId, base, baseTip: BASE_SHA, existing: null }),
      open: () => Promise.reject(new Error("should not open workspace without verified checkpoint")),
    };

    const res = await runTicket({
      mode: "simulated",
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      config,
      tracker,
      writer: brandSimulatedWriter(tracker),
      workspace,
      checkpoints,
      roleScope: "review",
      prompt: { skills, checkCommand: "npm test" },
      preflight: { kind: "run", hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "dummy-claude" }, probe: makeSimProbe() },
      selectTicket: (snapshot, ticketId) => {
        const ticket = snapshot.tickets.find((t) => t.id === ticketId);
        if (ticket === undefined) return { ok: false as const, reason: "missing" };
        return { ok: true as const, ticket, base: { branch: "main", sha: BASE_SHA } };
      },
    });
    expect(res.outcome).toBe("refused");
  });

  it.each([1, 2, 3, 5])("hands a rejected re-review back to Fix until maxFixCycles=%i or the 3 workflow rounds run out, then blocks", async (maxFixCycles) => {
    const config = { ...makeMultiProviderConfig("deterministic"), maxFixCycles };
    const checkpoints = createInMemoryCheckpointStore();
    const tracker = createSimulatedTracker({
      scope: "example-org/example-repo",
      defaultBranch: () => Promise.resolve({ name: "main", sha: BASE_SHA }),
      tickets: [
        {
          id: "7",
          displayId: "#7",
          title: "Add greeting script",
          body: "Create greeting.sh printing hello.",
          state: "open",
          labels: ["ready-for-agent"],
          parentId: null,
          subIssueCount: 0,
          blockedBy: { status: "loaded", items: [] },
          blocking: { status: "loaded", items: [] },
        },
      ],
    });
    const skills = loadBundledSkills();
    let remoteTip: string | null = null;
    const workspace: GitWorkspace = {
      inspect: (ticketId, base) =>
        Promise.resolve({
          ticketId,
          base,
          baseTip: BASE_SHA,
          existing:
            remoteTip === null
              ? null
              : { tip: remoteTip, assessment: { status: "valid", record: { ticketId, branch: base.branch, sha: base.sha } }, containsBase: true },
        }),
      open: (plan): Promise<WorkSession> => {
        let head = plan.kind === "resume" ? plan.tip : BASE_SHA;
        return Promise.resolve({
          runAgent: (request) => {
            head = request.mode === "fix" ? HEAD_2 : HEAD_1;
            const out = simulatedOutput("opencode", "ok", config.roles.implement.modelId, "Done.\n<promise>COMPLETE</promise>");
            return Promise.resolve({ lines: out.lines, exitCode: out.exitCode, timedOut: false });
          },
          state: () => Promise.resolve({ head, newCommits: 1, differsFromBase: true, uncommitted: [], branchStatus: "ok" }),
          runCheck: () => Promise.resolve({ status: "passed" }),
          publish: () => {
            remoteTip = head;
            return Promise.resolve({ status: "pushed", head });
          },
          diffAgainstBase: () =>
            Promise.resolve({
              baseBranch: "main",
              baseSha: BASE_SHA,
              headSha: head,
              diffStat: " greeting.sh | 1 +",
              diff: "+echo hi",
              changedFiles: ["greeting.sh"],
              commitMessages: ["Add greeting.sh"],
            }),
          runReview: () => {
            const verdict =
              head === HEAD_1
                ? {
                    verdict: "request-changes",
                    summary: "Issue found.",
                    findings: [
                      {
                        id: "F-1",
                        axis: "correctness",
                        severity: "blocking",
                        file: "greeting.sh",
                        line: 1,
                        summary: "Broken",
                        evidence: "Broken output",
                        suggestedFix: "Fix output",
                      },
                    ],
                    priorFindings: [],
                  }
                : {
                    verdict: "request-changes",
                    summary: "Still broken.",
                    findings: [],
                    priorFindings: [{ id: "F-1", status: "still-open", evidence: "Still wrong" }],
                  };
            return Promise.resolve({
              run: {
                lines: [
                  JSON.stringify({
                    type: "result",
                    subtype: "success",
                    is_error: false,
                    structured_output: verdict,
                    result: JSON.stringify(verdict),
                  }),
                ],
                exitCode: 0,
                timedOut: false,
              },
              mutated: false,
              mutatedFiles: [],
            });
          },
          checkBaseTip: () => Promise.resolve(BASE_SHA),
          close: () => Promise.resolve(),
        });
      },
    };
    const baseDeps = {
      mode: "simulated" as const,
      repositoryId: "example-org/example-repo",
      ticketId: "7",
      config,
      tracker,
      writer: brandSimulatedWriter(tracker),
      workspace,
      checkpoints,
      prompt: { skills, checkCommand: "npm test" },
      selectTicket: (snapshot: Awaited<ReturnType<typeof tracker.readQueueSnapshot>>, ticketId: string) => {
        const ticket = snapshot.tickets.find((t) => t.id === ticketId);
        if (ticket === undefined) return { ok: false as const, reason: "missing" };
        return { ok: true as const, ticket, base: { branch: "main", sha: BASE_SHA } };
      },
    };

    expect(
      (await runTicket({ ...baseDeps, roleScope: "implement", preflight: { kind: "run", hostEnv: { SANDCASTLE_OPENROUTER_API_KEY: "dummy-or" }, probe: makeSimProbe() } })).outcome,
    ).toBe("ready-for-review");
    expect(
      (await runTicket({ ...baseDeps, roleScope: "review", preflight: { kind: "run", hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "dummy-claude" }, probe: makeSimProbe() } })).outcome,
    ).toBe("needs-fix");
    const outcomes: string[] = [];
    let rereview;
    do {
      expect(
        (await runTicket({ ...baseDeps, roleScope: "fix", preflight: { kind: "run", hostEnv: { SANDCASTLE_OPENROUTER_API_KEY: "dummy-or" }, probe: makeSimProbe() } })).outcome,
      ).toBe("ready-for-review");
      rereview = await runTicket({
        ...baseDeps,
        roleScope: "review",
        preflight: { kind: "run", hostEnv: { SANDCASTLE_CLAUDE_API_KEY: "dummy-claude" }, probe: makeSimProbe() },
      });
      outcomes.push(rereview.outcome);
    } while (rereview.outcome === "needs-fix" && outcomes.length < 10);
    const expected = { 1: ["blocked"], 2: ["needs-fix", "blocked"], 3: ["needs-fix", "needs-fix", "blocked"], 5: ["needs-fix", "needs-fix", "blocked"] };
    expect(outcomes).toEqual(expected[maxFixCycles as keyof typeof expected]);
  });
});
