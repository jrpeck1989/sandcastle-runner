import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCliAsync } from "../src/cli/index.ts";
import { runPublishCommand, runReportCommand } from "../src/cli/run.ts";
import { CHECKPOINT_SCHEMA_VERSION, type CheckpointRecord } from "../src/core/checkpoint.ts";
import { generateDeterministicPrCopy } from "../src/core/pr-copywriter.ts";
import { createFakeGitHub, TEST_MAIN_SHA, TEST_REPO } from "./helpers/fake-github.ts";

const HEAD_SHA = "b".repeat(40);
const POLICY_DIGEST = "e".repeat(64);

describe("CLI run, publish, and report commands", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeRepoDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "sandcastle-cli-run-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "sandcastle-runner.config.json"), JSON.stringify({ schemaVersion: 1 }));
    return dir;
  };

  it("completes the full preflight -> claim -> implement -> verify -> review -> pr-copy -> publish -> report sequence via `run --mode simulated`", async () => {
    const dir = makeRepoDir();
    const res = await runCliAsync(["run", "--mode", "simulated", "--ticket", "7", "--json"], {
      cwd: dir,
      env: { PATH: process.env.PATH },
    });

    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      outcome: string;
      ticketId: string;
      pull?: { number: number; headSha: string; baseSha: string };
      checkReport?: { status: string; externalId?: string };
      autoMerge?: boolean;
      next?: string;
    };
    expect(parsed.outcome).toBe("published");
    expect(parsed.ticketId).toBe("7");
    expect(parsed.pull?.number).toBe(1);
    expect(parsed.autoMerge).toBe(false);
    expect(parsed.checkReport?.status).toBe("reported");
    expect(parsed.checkReport?.externalId).toBe(`pr-1:${parsed.pull?.baseSha ?? ""}`);
    expect(parsed.next).toBe("human-review");
  }, 15_000);

  it("executes standalone `publish` and `report` stage commands from a persisted checkpoint using separate tokens", async () => {
    const dir = makeRepoDir();
    const approval = {
      repositoryId: TEST_REPO,
      ticketId: "12",
      branch: "factory/issue-12",
      baseBranch: "main",
      baseSha: TEST_MAIN_SHA,
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      reviewerHarness: "codex" as const,
      reviewerModelId: "gpt-5.2-codex",
      reviewerUnderlyingModel: "gpt-5.2-codex",
      implementerHarness: "claude-code" as const,
      implementerModelId: "claude-opus-5-5",
      implementerUnderlyingModel: "claude-opus-5-5",
      distinctReviewerVerified: true,
      approvedRound: 1,
      fixCyclesRun: 0,
      approvedAt: "2026-12-18T00:00:00.000Z",
    };
    const prCopy = generateDeterministicPrCopy({
      ticket: { id: "12", displayId: "#12", title: "Separated publish and report jobs", body: "Spec" },
      branch: "factory/issue-12",
      base: { branch: "main", sha: TEST_MAIN_SHA },
      headSha: HEAD_SHA,
      diff: {
        baseBranch: "main",
        baseSha: TEST_MAIN_SHA,
        headSha: HEAD_SHA,
        diffStat: " src/a.ts | 2 ++\n 1 file changed, 2 insertions(+)",
        diff: "",
        changedFiles: ["src/a.ts"],
        commitMessages: ["Add a"],
      },
      checkCommand: "npm run check",
      check: { status: "passed" },
      review: {
        status: "approved",
        fixCyclesRun: 0,
        maxFixCycles: 3,
        maxReviewParseRetries: 2,
        rounds: [],
        remainingFindings: [],
      },
      approval,
    });

    const checkpointPath = join(dir, "checkpoint.json");
    const checkpoint: CheckpointRecord = {
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      repositoryId: TEST_REPO,
      ticketId: "12",
      branch: "factory/issue-12",
      baseBranch: "main",
      baseSha: TEST_MAIN_SHA,
      headSha: HEAD_SHA,
      policyDigest: POLICY_DIGEST,
      stage: "pr-copied",
      round: 1,
      runId: "gha-run-1",
      attempt: 1,
      updatedAt: "2026-12-18T00:00:00.000Z",
      checkStatus: "passed",
      newCommits: 1,
      reviewState: {
        reviewRound: 1,
        fixCyclesRun: 0,
        outstandingFindings: [],
        allFindingIds: [],
        rounds: [],
        approvedEvidence: approval,
      },
      prCopyState: {
        title: prCopy.title,
        body: prCopy.body,
        mode: prCopy.mode,
        reviewRecordIncluded: prCopy.reviewRecordIncluded,
        bodyDigest: prCopy.bodyDigest,
      },
    };
    writeFileSync(checkpointPath, JSON.stringify(checkpoint, null, 2));

    const fake = createFakeGitHub([], {
      branches: { main: TEST_MAIN_SHA, "factory/issue-12": HEAD_SHA },
      checkRunAppSlug: "sandcastle-review-app",
    });

    writeFileSync(
      join(dir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        notifier: { targets: [{ type: "local", file: "alerts.log", command: "touch ran-a-command" }, { type: "github-summary" }] },
      }),
    );
    // Job 3 (Publish): uses ONLY GITHUB_PUBLISH_TOKEN; writes PR #1 and updates checkpoint to "published".
    const pubRes = await runPublishCommand(["--checkpoint", checkpointPath, "--repo", TEST_REPO, "--json"], {
      cwd: dir,
      env: { GITHUB_PUBLISH_TOKEN: "publish-only-token-123456", GITHUB_STEP_SUMMARY: join(dir, "summary.md"), PATH: process.env.PATH },
      fetchFn: fake.fetchFn,
    });
    expect(pubRes.exitCode).toBe(0);
    const pubJson = JSON.parse(pubRes.stdout) as { ok: boolean; action: string; pull: { number: number } };
    expect(pubJson).toMatchObject({ ok: true, action: "created", pull: { number: 1 } });
    expect(fake.mutations.every((m) => !m.url.includes("/check-runs"))).toBe(true);

    // The stage that opens the PR also announces it, but never runs a command from the checkout.
    for (const file of ["alerts.log", "summary.md"]) {
      expect(readFileSync(join(dir, file), "utf8")).toContain(`https://github.com/${TEST_REPO}/pull/1`);
    }
    expect(existsSync(join(dir, "ran-a-command"))).toBe(false);

    const afterPub = JSON.parse(readFileSync(checkpointPath, "utf8")) as CheckpointRecord;
    expect(afterPub.stage).toBe("published");
    expect(afterPub.publicationState?.prNumber).toBe(1);
    expect(afterPub.publicationState?.checkReported).toBe(false);

    // Job 4 (Report): uses ONLY GITHUB_REPORT_TOKEN; posts check run with external_id and updates checkpoint to "reported".
    const reportRes = await runReportCommand(["--checkpoint", checkpointPath, "--repo", TEST_REPO, "--json"], {
      cwd: dir,
      env: { GITHUB_REPORT_TOKEN: "checks-only-token-987654" },
      fetchFn: fake.fetchFn,
    });
    expect(reportRes.exitCode).toBe(0);
    const reportJson = JSON.parse(reportRes.stdout) as { ok: boolean; externalId: string; checkName: string };
    expect(reportJson).toMatchObject({
      ok: true,
      externalId: `pr-1:${TEST_MAIN_SHA}`,
      checkName: "factory/independent-review",
    });

    const afterReport = JSON.parse(readFileSync(checkpointPath, "utf8")) as CheckpointRecord;
    expect(afterReport.stage).toBe("reported");
    expect(afterReport.publicationState?.checkReported).toBe(true);
    expect(afterReport.publicationState?.checkExternalId).toBe(`pr-1:${TEST_MAIN_SHA}`);

    // If base drifted on remote PR before a report retry, standalone report fails closed with exitCode 1!
    fake.mutatePull(1, { baseSha: "f".repeat(40) });
    const staleReport = await runReportCommand(["--checkpoint", checkpointPath, "--repo", TEST_REPO, "--json"], {
      cwd: dir,
      env: { GITHUB_REPORT_TOKEN: "checks-only-token-987654" },
      fetchFn: fake.fetchFn,
    });
    expect(staleReport.exitCode).toBe(1);
    const staleJson = JSON.parse(staleReport.stdout) as { ok: boolean; code: string };
    expect(staleJson).toMatchObject({ ok: false, code: "pr-base-drift" });
  });
});
