import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLedgerCommandHook } from "../src/adapters/ledger-command.ts";
import { createSimulatedFactory } from "../src/adapters/simulated-factory.ts";
import { parseRunnerConfig } from "../src/core/config-schema.ts";
import { createRecordingNotifier, fixedClock } from "../src/core/engine-ports.ts";
import {
  withRunLedger,
  type LedgerBeginPayload,
  type LedgerEndPayload,
  type RunLedgerHook,
} from "../src/core/run-ledger.ts";
import { SIMULATED_ISSUE_ID } from "../src/core/implement-scenarios.ts";

const SECRET = "dummy-ledger-secret-123456";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-ledger-"));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
};

const recordingLedger = (): RunLedgerHook & { readonly begins: LedgerBeginPayload[]; readonly ends: LedgerEndPayload[] } => {
  const begins: LedgerBeginPayload[] = [];
  const ends: LedgerEndPayload[] = [];
  return {
    begins,
    ends,
    begin: (payload) => {
      begins.push(payload);
      return Promise.resolve();
    },
    end: (payload) => {
      ends.push(payload);
      return Promise.resolve();
    },
  };
};

const factoryWith = async (ledger: RunLedgerHook) => {
  const notifier = createRecordingNotifier();
  const factory = await createSimulatedFactory({ enablePublishReport: true, ledger, notifier });
  cleanups.push(factory.cleanup);
  return { factory, notifier };
};

describe("ledger payloads from a real delivery run", { timeout: 15_000 }, () => {
  it("opens the entry before any model call and closes it with usage and the PR it produced", async () => {
    const ledger = recordingLedger();
    let probesAtBegin = -1;
    const { factory } = await factoryWith({
      ...ledger,
      begin: (payload) => {
        probesAtBegin = factory.probes.count;
        return ledger.begin?.(payload) ?? Promise.resolve();
      },
    });
    const result = await factory.run({ ticketId: SIMULATED_ISSUE_ID, runId: "run-7" });
    expect(result.outcome).toBe("published");
    if (result.outcome !== "published") return;

    expect(probesAtBegin).toBe(0);
    expect(ledger.begins).toEqual([
      expect.objectContaining({ schemaVersion: 1, phase: "begin", runId: "run-7", ticketId: SIMULATED_ISSUE_ID, mode: "simulated" }),
    ]);
    expect(ledger.begins[0]?.roles).toContainEqual({
      role: "implement",
      harness: factory.config.roles.implement.harness,
      modelId: factory.config.roles.implement.modelId,
    });

    expect(ledger.ends).toHaveLength(1);
    const end = ledger.ends[0];
    expect(end).toMatchObject({
      phase: "end",
      runId: "run-7",
      outcome: "published",
      artifacts: {
        branch: result.branch,
        headSha: await factory.project.remoteTip(result.branch),
        pullRequest: { number: result.pull.number, url: result.pull.url },
      },
    });
    // Four preflight probes (implement, review, fix, pr-writer), one implementation, one review, and one pr-writer.
    expect(end?.usage.totals.invocations).toBe(7);
    expect(end?.usage.byHarness.map((entry) => entry.harness).sort()).toEqual(
      [...new Set([factory.config.roles.implement.harness, factory.config.roles.review.harness])].sort(),
    );
  });

  it("closes the entry for a blocked run, with the reasons and the usage already spent", async () => {
    const ledger = recordingLedger();
    const { factory, notifier } = await factoryWith(ledger);
    const result = await factory.run({ ticketId: SIMULATED_ISSUE_ID, behaviour: "blocked" });
    expect(result.outcome).toBe("blocked");
    expect(ledger.ends).toEqual([
      expect.objectContaining({ outcome: "blocked", reasons: [expect.objectContaining({ code: "agent-blocked" }), expect.anything()] }),
    ]);
    expect(ledger.ends[0]?.usage.totals.invocations).toBeGreaterThan(0);
    expect(notifier.events.map((event) => event.type)).toContain("blocked");
  });

  it("closes the entry for a run that was refused before it claimed the ticket", async () => {
    const ledger = recordingLedger();
    const { factory } = await factoryWith(ledger);
    const result = await factory.run({ ticketId: "999" });
    expect(result.outcome).toBe("refused");
    expect(ledger.ends).toEqual([expect.objectContaining({ outcome: "refused" })]);
    expect(ledger.ends[0]?.artifacts).toEqual({});
  });
});

describe("the begin/end guarantee", () => {
  const start = {
    runId: "run-1",
    repositoryId: "example-org/example-repo",
    ticketId: "7",
    mode: "live" as const,
    roles: [],
  };
  const clock = fixedClock("2026-12-18T08:15:00.000Z");

  it("closes the entry when the run itself throws, then lets the error through", async () => {
    const ledger = recordingLedger();
    const run = withRunLedger({ ledger, start, clock, secrets: [SECRET], usage: () => [] }, () =>
      Promise.reject(new Error(`tracker rejected ${SECRET}`)),
    );
    await expect(run).rejects.toThrow("tracker rejected");
    expect(ledger.ends).toEqual([
      expect.objectContaining({
        outcome: "failed",
        reasons: [{ code: "run-error", detail: "tracker rejected [redacted]" }],
      }),
    ]);
  });

  it("runs anyway when begin fails, and then never calls end", async () => {
    const warnings: string[] = [];
    let ended = false;
    const result = await withRunLedger(
      {
        ledger: {
          begin: () => Promise.reject(new Error(`ledger down ${SECRET}`)),
          end: () => {
            ended = true;
            return Promise.resolve();
          },
        },
        start,
        clock,
        secrets: [SECRET],
        usage: () => [],
        onWarning: (warning) => warnings.push(warning),
      },
      () => Promise.resolve({ outcome: "refused", ticketId: "7", displayId: "#7", stage: "ticket", reasons: ["no"] }),
    );
    expect(result.outcome).toBe("refused");
    expect(ended).toBe(false);
    expect(warnings).toEqual([expect.stringContaining("ledger down [redacted]")]);
  });

  it("keeps the run's result when end fails or never answers", async () => {
    const warnings: string[] = [];
    const result = await withRunLedger(
      {
        ledger: { end: () => new Promise(() => undefined) },
        start,
        clock,
        secrets: [],
        usage: () => [],
        timeoutMs: 20,
        onWarning: (warning) => warnings.push(warning),
      },
      () => Promise.resolve({ outcome: "refused", ticketId: "7", displayId: "#7", stage: "ticket", reasons: ["no"] }),
    );
    expect(result.outcome).toBe("refused");
    expect(warnings).toHaveLength(1);
  });
});

describe("ledger commands", () => {
  const payload: LedgerBeginPayload = {
    schemaVersion: 1,
    phase: "begin",
    runId: "run-1",
    repositoryId: "example-org/example-repo",
    ticketId: "7",
    mode: "live",
    roles: [],
    startedAt: "2026-12-18T08:15:00.000Z",
  };

  it("passes the JSON on stdin and only the environment variables the config names", async () => {
    const dir = tempDir();
    const hook = createLedgerCommandHook({
      beginCommand: "cat > begin.json; env > begin.env",
      cwd: dir,
      env: { PATH: process.env.PATH, LEDGER_TOKEN: "dummy-ledger-token", GITHUB_TOKEN: "dummy-github-token" },
      forwardEnv: ["LEDGER_TOKEN"],
    });
    await hook.begin?.(payload);
    expect(JSON.parse(readFileSync(join(dir, "begin.json"), "utf8"))).toEqual(payload);
    const env = readFileSync(join(dir, "begin.env"), "utf8");
    expect(env).toContain("LEDGER_TOKEN=dummy-ledger-token");
    expect(env).toContain("SANDCASTLE_RUN_ID=run-1");
    expect(env).not.toContain("dummy-github-token");
    expect(hook).not.toHaveProperty("end");
  });

  it("rejects when the command fails", async () => {
    const hook = createLedgerCommandHook({ beginCommand: "echo nope; exit 4", cwd: tempDir(), env: {} });
    await expect(hook.begin?.(payload)).rejects.toThrow(/exited with 4.*nope/);
  });
});

describe("ledger configuration", () => {
  it("accepts environment variable names for the commands and refuses model or GitHub credentials", () => {
    const bookend = { enabled: true, beginCommand: "ledger begin", endCommand: "ledger end", env: ["LEDGER_TOKEN"] };
    const parsed = parseRunnerConfig({ schemaVersion: 1, bookend });
    expect(parsed.ok && parsed.config.bookend).toEqual(bookend);

    const refused = parseRunnerConfig({ schemaVersion: 1, bookend: { ...bookend, env: ["ANTHROPIC_API_KEY"] } });
    expect(refused.ok ? [] : refused.issues.map((issue) => issue.path)).toEqual(["bookend.env[0]"]);
  });
});
