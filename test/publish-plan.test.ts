import { describe, expect, it } from "vitest";
import { planPublish, pushOutcome, type PublishFacts } from "../src/core/publish-plan.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const QUARANTINE = "refs/factory/quarantine/factory/issue-7/history-rewritten-1234";

const facts = (overrides: Partial<PublishFacts> = {}): PublishFacts => ({
  branch: "factory/issue-7",
  tip: B,
  expected: A,
  remote: { ok: true, tip: A },
  branchOutcome: { kind: "ok" },
  ...overrides,
});

const rejection = (overrides: Partial<PublishFacts>) => {
  const plan = planPublish(facts(overrides));
  if (plan.action !== "none" || plan.result.status !== "rejected") {
    throw new Error(`expected a rejection, got ${JSON.stringify(plan)}`);
  }
  return plan.result;
};

describe("planPublish", () => {
  it("pushes new commits when the remote tip matches expected and branch outcome is ok", () => {
    expect(planPublish(facts())).toEqual({ action: "push" });
  });

  it("pushes nothing when the remote already holds the commit", () => {
    expect(planPublish(facts({ tip: A }))).toEqual({ action: "none", result: { status: "up-to-date" } });
  });

  it("rejects as remote-changed when the remote branch moved, was deleted, or appeared during the run", () => {
    expect(rejection({ remote: { ok: true, tip: C } })).toMatchObject({
      code: "remote-changed",
      detail: expect.stringContaining("changed during the run: expected aaaaaaa, found ccccccc") as string,
    });
    expect(rejection({ remote: { ok: true, tip: null } })).toMatchObject({
      code: "remote-changed",
      detail: expect.stringContaining("expected aaaaaaa, found no branch") as string,
    });
    expect(rejection({ expected: null })).toMatchObject({
      code: "remote-changed",
      detail: expect.stringContaining("expected no branch, found aaaaaaa") as string,
    });
  });

  it("reports remote-unreachable when ls-remote fails", () => {
    expect(rejection({ remote: { ok: false, error: "fatal: unable to access the remote" } })).toMatchObject({
      code: "remote-unreachable",
      detail: expect.stringContaining("could not read factory/issue-7 on the remote") as string,
    });
  });

  it("rejects history-rewritten and surfaces the quarantine ref", () => {
    expect(
      rejection({
        branchOutcome: { kind: "history-rewritten", quarantineRef: QUARANTINE },
      }),
    ).toEqual({
      status: "rejected",
      code: "history-rewritten",
      quarantineRef: QUARANTINE,
      detail: expect.stringContaining(QUARANTINE) as string,
    });
  });

  it("rejects branch-renamed cleanly and surfaces the quarantine ref", () => {
    const renameRef = "refs/factory/quarantine/factory/issue-7/branch-renamed-5678";
    expect(
      rejection({
        branchOutcome: { kind: "branch-renamed", actualBranch: "agent/other", quarantineRef: renameRef },
      }),
    ).toEqual({
      status: "rejected",
      code: "branch-renamed",
      quarantineRef: renameRef,
      detail: expect.stringContaining("agent/other") as string,
    });
  });

  it("reports branch-renamed and history-rewritten even when remote moved? No — remote movement is reported first when remote changed", () => {
    expect(
      rejection({
        remote: { ok: true, tip: C },
        branchOutcome: { kind: "history-rewritten", quarantineRef: QUARANTINE },
      }),
    ).toMatchObject({
      code: "remote-changed",
      detail: expect.stringContaining("changed during the run") as string,
    });
  });
});

describe("pushOutcome", () => {
  it("reports pushed on exit code 0", () => {
    expect(pushOutcome("factory/issue-7", { code: 0, stderr: "" })).toEqual({ status: "pushed" });
  });

  it("classifies non-fast-forward or moved remote tip as remote-changed", () => {
    expect(
      pushOutcome("factory/issue-7", { code: 1, stderr: " ! [rejected] factory/issue-7 -> factory/issue-7 (fetch first)\n" }),
    ).toMatchObject({
      status: "rejected",
      code: "remote-changed",
    });

    expect(
      pushOutcome(
        "factory/issue-7",
        { code: 1, stderr: "error: failed to push some refs" },
        { expected: A, remoteAfter: { ok: true, tip: C } },
      ),
    ).toMatchObject({
      status: "rejected",
      code: "remote-changed",
      detail: expect.stringContaining("changed during the push") as string,
    });
  });

  it("classifies permission, branch protection, and pre-receive hook refusals as push-refused, not remote-changed", () => {
    expect(
      pushOutcome(
        "factory/issue-7",
        {
          code: 1,
          stderr: "remote: error: GH006: Protected branch update failed\n ! [remote rejected] factory/issue-7 -> factory/issue-7 (protected branch hook declined)\n",
        },
        { expected: A, remoteAfter: { ok: true, tip: A } },
      ),
    ).toMatchObject({
      status: "rejected",
      code: "push-refused",
      detail: expect.stringContaining("GH006") as string,
    });

    expect(
      pushOutcome(
        "factory/issue-7",
        { code: 128, stderr: "remote: Permission to example-org/example-repo.git denied to bot.\nfatal: unable to access: The requested URL returned error: 403\n" },
        { expected: A, remoteAfter: { ok: true, tip: A } },
      ),
    ).toMatchObject({
      status: "rejected",
      code: "push-refused",
    });

    expect(
      pushOutcome(
        "factory/issue-7",
        { code: 1, stderr: " ! [remote rejected] factory/issue-7 -> factory/issue-7 (pre-receive hook declined)\n" },
        { expected: A, remoteAfter: { ok: true, tip: A } },
      ),
    ).toMatchObject({
      status: "rejected",
      code: "push-refused",
    });
  });

  it("classifies network or missing-remote errors as remote-unreachable", () => {
    expect(
      pushOutcome(
        "factory/issue-7",
        { code: 128, stderr: "fatal: Could not read from remote repository.\n" },
        { expected: A, remoteAfter: { ok: false, error: "Could not resolve host" } },
      ),
    ).toMatchObject({
      status: "rejected",
      code: "remote-unreachable",
    });

    expect(
      pushOutcome("factory/issue-7", { code: 128, stderr: "fatal: unable to access 'https://example.invalid/repo.git/': Could not resolve host\n" }),
    ).toMatchObject({
      status: "rejected",
      code: "remote-unreachable",
    });
  });

  it("falls back to push-refused rather than falsely blaming remote-changed when remote tip did not move", () => {
    expect(
      pushOutcome(
        "factory/issue-7",
        { code: 128, stderr: "" },
        { expected: A, remoteAfter: { ok: true, tip: A } },
      ),
    ).toMatchObject({
      status: "rejected",
      code: "push-refused",
      detail: expect.stringContaining("exit code 128") as string,
    });
  });
});
