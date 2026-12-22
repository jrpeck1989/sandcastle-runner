/**
 * Runs the real `.github/workflows/delivery.yml` job graph with a scripted or the
 * real simulated action, to prove how many fix-and-re-review rounds a delivery
 * with separate provider jobs runs, and that unapproved code never gets further.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { runActionStage } from "../src/action/stages.ts";
import { PROVIDER_SEPARATED_MAX_FIX_CYCLES, providerSecretSlotNames } from "../src/core/action-stages.ts";
import { HARNESS_IDS } from "../src/core/harness-registry.ts";
import { runWorkflow, type ActionCall, type ActionReply, type WorkflowJob } from "./helpers/workflow-runner.ts";

const workflowPath = fileURLToPath(new URL("../.github/workflows/delivery.yml", import.meta.url));
const { jobs } = parseYaml(readFileSync(workflowPath, "utf8")) as { readonly jobs: Record<string, WorkflowJob> };

const tempDirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-fix-rounds-"));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The rounds as the run page shows them: Claude implements and fixes, Codex reviews. */
const ROUND_JOBS = [
  ["engineer-fix-claude", "engineer-rereview-codex"],
  ["engineer-fix-2-claude", "engineer-rereview-2-codex"],
  ["engineer-fix-3-claude", "engineer-rereview-3-codex"],
] as const;
const roundsOf = (count: number): string[] => ROUND_JOBS.slice(0, count).flat();
const BEFORE_FIXES = ["plan-claim", "engineer-implement-claude", "engineer-review-codex"];

const providerSecrets = Object.fromEntries(HARNESS_IDS.flatMap((harness) => providerSecretSlotNames(harness)).map((name) => [name, `dummy-${name}`]));

type Interruption = "failure" | "cancelled" | "skipped";

interface Script {
  readonly maxFixCycles: number;
  /** The reviewer approves once this many fixes were made. Leave it out for a reviewer that never approves. */
  readonly approveAfter?: number;
  readonly prWriter?: "codex" | "";
  readonly interrupt?: Readonly<Record<string, Interruption>>;
}

/** What the scripted action keeps in the artifact, in place of the checkpoint and candidate bundle. */
interface Candidate {
  readonly fixes: number;
  readonly reviewed: number | null;
  readonly approved: boolean;
}

const deliver = async ({ maxFixCycles, approveAfter, prWriter = "codex", interrupt = {} }: Script) => {
  const published: Candidate[] = [];
  const copied: Candidate[] = [];
  const secretsByJob: Record<string, readonly string[]> = {};

  const onAction = ({ jobId, env }: ActionCall): Promise<ActionReply> => {
    const reply = (outputs: Record<string, string> = {}): Promise<ActionReply> => Promise.resolve({ ok: true, outputs });
    const file = join(env["INPUT_ARTIFACT-DIR"] ?? "", "candidate.json");
    const read = (): Candidate => JSON.parse(readFileSync(file, "utf8")) as Candidate;
    const write = (candidate: Candidate): void => {
      writeFileSync(file, JSON.stringify(candidate));
    };
    if (env.INPUT_STAGE === "engineer") {
      secretsByJob[jobId] = Object.keys(env).filter((name) => name in providerSecrets && env[name] !== "");
    }
    if (env.INPUT_STAGE === "plan-claim") {
      mkdirSync(env["INPUT_ARTIFACT-DIR"] ?? "", { recursive: true });
      return reply({
        should_run: "true",
        ticket_id: "7",
        provider_mode: "provider-separated",
        implement_provider: "claude-code",
        review_provider: "codex",
        fix_provider: "claude-code",
        pr_writer_provider: prWriter,
        tracker_config: "{}",
      });
    }
    if (env.INPUT_STAGE === "publish") {
      published.push(read());
      return reply({ published: "true", pr_number: "41" });
    }
    if (env.INPUT_STAGE !== "engineer") return reply();
    switch (env["INPUT_ROLE-SCOPE"]) {
      case "implement":
        write({ fixes: 0, reviewed: null, approved: false });
        return reply();
      case "review": {
        const { fixes } = read();
        const approved = approveAfter !== undefined && fixes >= approveAfter;
        write({ fixes, reviewed: fixes, approved });
        return reply({ approved: String(approved), needs_fix: String(!approved && fixes < maxFixCycles) });
      }
      case "fix": {
        const candidate = read();
        // A fix must answer the newest review, or it would redo an earlier round.
        expect(candidate).toEqual({ fixes: candidate.fixes, reviewed: candidate.fixes, approved: false });
        write({ ...candidate, fixes: candidate.fixes + 1 });
        return reply();
      }
      default:
        copied.push(read());
        return reply();
    }
  };

  const run = await runWorkflow({
    jobs,
    inputs: { mode: "live", "stack-drain": false },
    secrets: providerSecrets,
    scratch: tempDir(),
    onAction,
    interrupt,
  });
  return { ...run, published, copied, secretsByJob };
};

describe("fix-and-re-review rounds with separate provider jobs (#20)", () => {
  it.each([1, 2, 3])("publishes the approved commit after %i round(s), with one provider's credentials per job", async (rounds) => {
    const run = await deliver({ maxFixCycles: 3, approveAfter: rounds });

    expect(run.errors).toEqual([]);
    expect(run.started).toEqual([...BEFORE_FIXES, ...roundsOf(rounds), "engineer-pr-writer-codex", "publish", "report", "settle"]);
    const approved = { fixes: rounds, reviewed: rounds, approved: true };
    expect(run.copied).toEqual([approved]);
    expect(run.published).toEqual([approved]);

    const engineerJobs = Object.entries(run.secretsByJob);
    expect(engineerJobs).toHaveLength(2 + rounds * 2 + 1);
    for (const [jobId, names] of engineerJobs) {
      const own = providerSecretSlotNames(jobId.endsWith("-claude") ? "claude-code" : "codex");
      expect([...names].sort(), jobId).toEqual([...own].sort());
    }
  });

  it.each([0, 1, 2, 3])("stops after maxFixCycles=%i without PR copy or Publish when the reviewer never approves", async (maxFixCycles) => {
    const run = await deliver({ maxFixCycles });
    expect(run.errors).toEqual([]);
    expect(run.started).toEqual([...BEFORE_FIXES, ...roundsOf(maxFixCycles), "settle"]);
    expect(run.artifacts).not.toContain("engineer-approved");
    expect(run.artifacts).not.toContain("engineer-output");
  });

  it.each([0, 1, 2, 3])("publishes straight after the approving review in round %i when PR copy needs no provider job", async (rounds) => {
    const run = await deliver({ maxFixCycles: 3, approveAfter: rounds, prWriter: "" });
    expect(run.errors).toEqual([]);
    expect(run.started).toEqual([...BEFORE_FIXES, ...roundsOf(rounds), "publish", "report", "settle"]);
    expect(run.published).toEqual([{ fixes: rounds, reviewed: rounds, approved: true }]);
  });

  const interrupted = roundsOf(3).flatMap((jobId) => (["failure", "cancelled", "skipped"] as const).map((result) => ({ jobId, result })));
  it.each(interrupted)("runs nothing but Settle Ticket after $jobId ends with $result", async ({ jobId, result }) => {
    for (const prWriter of ["codex", ""] as const) {
      const run = await deliver({ maxFixCycles: 3, approveAfter: 3, prWriter, interrupt: { [jobId]: result } });
      const before = [...BEFORE_FIXES, ...roundsOf(3).slice(0, roundsOf(3).indexOf(jobId))];
      expect(run.started).toEqual([...before, ...(result === "skipped" ? [] : [jobId]), "settle"]);
      expect(run.published).toEqual([]);
      expect(run.copied).toEqual([]);
    }
  });

  it("has exactly as many rounds in the workflow as the engine allows", () => {
    for (const stage of ["fix", "rereview"]) {
      const rounds = Object.keys(jobs).filter((id) => new RegExp(`^engineer-${stage}(?:-\\d+)?-claude$`).test(id));
      expect(rounds).toHaveLength(PROVIDER_SEPARATED_MAX_FIX_CYCLES);
    }
  });
});

describe("simulated delivery with separate provider jobs", () => {
  /** Runs the workflow with the real action, in simulated mode, against a reviewer that never approves. */
  const simulate = async (maxFixCycles: number) => {
    const scratch = tempDir();
    writeFileSync(
      join(scratch, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        maxFixCycles,
        checks: { command: "true" },
        verifiedCapabilities: { requireVerifiedModels: false },
        roles: { implement: { preset: "claude-opus" }, review: { preset: "codex-astra" }, fix: { preset: "claude-opus" } },
      }),
    );
    const log: Record<string, string> = {};
    const run = await runWorkflow({
      jobs,
      inputs: {
        mode: "simulated",
        "config-path": "sandcastle-runner.config.json",
        issue: "",
        "default-branch": "main",
        "simulated-review": "reject",
        "stack-drain": false,
      },
      scratch,
      onAction: async ({ jobId, env }) => {
        const outputFile = join(scratch, `${jobId}.outputs`);
        writeFileSync(outputFile, "");
        const result = await runActionStage({ cwd: scratch, env: { ...env, GITHUB_OUTPUT: outputFile } });
        log[jobId] = result.stdout;
        const outputs = Object.fromEntries(
          [...readFileSync(outputFile, "utf8").matchAll(/^(\w+)<<SANDCASTLE_EOF\n([\s\S]*?)\nSANDCASTLE_EOF$/gm)].map((m) => [m[1] ?? "", m[2] ?? ""]),
        );
        return { ok: result.exitCode === 0, outputs };
      },
    });
    return { run, log };
  };

  it.each([0, 2])("runs %i round(s) for that maxFixCycles, then ends unapproved", async (maxFixCycles) => {
    const { run, log } = await simulate(maxFixCycles);
    expect(run.errors).toEqual([]);
    expect(run.started).toEqual([...BEFORE_FIXES, ...roundsOf(maxFixCycles), "settle"]);
    const last = [...BEFORE_FIXES, ...roundsOf(maxFixCycles)].at(-1) ?? "";
    expect(log[last]).toContain("The independent review did not approve this change");
    expect(log[last]).toContain(`${String(maxFixCycles)} / ${String(maxFixCycles)} fix cycle(s)`);
  }, 120_000);

  it("runs 3 rounds and says so when the config asks for more", async () => {
    const { run, log } = await simulate(5);
    expect(run.started).toEqual([...BEFORE_FIXES, ...roundsOf(3), "settle"]);
    expect(log["plan-claim"]).toMatch(/^::warning::.*maxFixCycles is 5.*at most 3/);
    expect(log["engineer-rereview-3-codex"]).toContain("3 / 3 fix cycle(s)");
  }, 120_000);
});
