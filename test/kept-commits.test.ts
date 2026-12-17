import { describe, expect, it } from "vitest";
import {
  decideKeepAfterAgentRead,
  keptRef,
  planLeftover,
  planStart,
  quarantineRef,
  shouldForgetKeptAfterPublish,
  type KeptCommits,
  type StartFacts,
} from "../src/core/kept-commits.ts";

const REMOTE = "a".repeat(40);
const KEPT = "b".repeat(40);
const TIP = "c".repeat(40);

const kept = (overrides: Partial<KeptCommits> = {}): KeptCommits => ({
  tip: KEPT,
  onRemote: false,
  extendsRemote: true,
  recordMatches: true,
  ...overrides,
});

const facts = (overrides: Partial<StartFacts> = {}): StartFacts => ({
  branch: "factory/issue-7",
  kind: "resume",
  remoteStart: REMOTE,
  kept: kept(),
  ...overrides,
});

const reason = (overrides: Partial<StartFacts>): string => {
  const plan = planStart(facts(overrides));
  if (plan.kind !== "stop") throw new Error(`expected the run to stop, got ${JSON.stringify(plan)}`);
  return plan.reason;
};

describe("quarantineRef and keptRef", () => {
  it("builds unique, valid quarantine ref names scoped by branch, reason, and token", () => {
    const first = quarantineRef("factory/issue-7", "history-rewritten", "abc1234-001");
    const second = quarantineRef("factory/issue-7", "history-rewritten", "abc1234-002");
    expect(first).toBe("refs/factory/quarantine/factory/issue-7/history-rewritten-abc1234-001");
    expect(second).toBe("refs/factory/quarantine/factory/issue-7/history-rewritten-abc1234-002");
    expect(first).not.toBe(second);
    expect(keptRef("factory/issue-7")).toBe("refs/factory/unpublished/factory/issue-7");
  });
});

describe("planStart", () => {
  it("starts fresh from the remote tip when nothing was kept", () => {
    expect(planStart(facts({ kept: null }))).toEqual({
      kind: "fresh",
      forgetKept: false,
      startTip: REMOTE,
      lastKnownRemoteTip: REMOTE,
      needsBaseRecordCommit: false,
    });
  });

  it("starts fresh on create and signals creating the base record commit", () => {
    expect(planStart(facts({ kind: "create", kept: null }))).toEqual({
      kind: "fresh",
      forgetKept: false,
      startTip: REMOTE,
      lastKnownRemoteTip: null,
      needsBaseRecordCommit: true,
    });
  });

  it("forgets kept commits once the remote already holds them", () => {
    expect(planStart(facts({ kept: kept({ onRemote: true, extendsRemote: false }) }))).toEqual({
      kind: "fresh",
      forgetKept: true,
      startTip: REMOTE,
      lastKnownRemoteTip: REMOTE,
      needsBaseRecordCommit: false,
    });
    expect(planStart(facts({ kept: kept({ onRemote: true, extendsRemote: true }) }))).toEqual({
      kind: "fresh",
      forgetKept: true,
      startTip: REMOTE,
      lastKnownRemoteTip: REMOTE,
      needsBaseRecordCommit: false,
    });
  });

  it("carries forward commits that extend an existing remote branch on resume", () => {
    expect(planStart(facts())).toEqual({
      kind: "carry-forward",
      tip: KEPT,
      startTip: KEPT,
      lastKnownRemoteTip: REMOTE,
      needsBaseRecordCommit: false,
    });
  });

  it("stops by default on create when unpublished commits exist locally so a deleted remote branch is not silently revived", () => {
    const text = reason({ kind: "create" });
    expect(text).toContain("does not exist on the remote");
    expect(text).toContain(keptRef("factory/issue-7"));
    expect(text).toContain("Nothing was discarded");
  });

  it("carries forward on create only when allowReviveDeletedBranch is explicitly enabled", () => {
    expect(planStart(facts({ kind: "create", allowReviveDeletedBranch: true }))).toEqual({
      kind: "carry-forward",
      tip: KEPT,
      startTip: KEPT,
      lastKnownRemoteTip: null,
      needsBaseRecordCommit: false,
    });
  });

  it("stops without discarding when kept commits diverged from remote or have a mismatched base record", () => {
    const diverged = reason({ kept: kept({ extendsRemote: false }) });
    expect(diverged).toContain("unpublished commits for factory/issue-7 at bbbbbbb");
    expect(diverged).toContain("do not contain the remote branch at aaaaaaa");
    expect(diverged).toContain("Nothing was discarded");

    const wrongBase = reason({ kept: kept({ recordMatches: false }) });
    expect(wrongBase).toContain("base record does not match");
  });
});

describe("decideKeepAfterAgentRead and shouldForgetKeptAfterPublish", () => {
  it("keeps new commits on an ok branch when tip differs from lastKnownRemoteTip", () => {
    expect(decideKeepAfterAgentRead({ kind: "ok", tip: TIP, lastKnownRemoteTip: REMOTE })).toEqual({
      action: "keep",
      tip: TIP,
    });
    expect(decideKeepAfterAgentRead({ kind: "ok", tip: REMOTE, lastKnownRemoteTip: REMOTE })).toEqual({
      action: "none",
    });
  });

  it("quarantines commits on history-rewritten and branch-renamed", () => {
    expect(
      decideKeepAfterAgentRead({ kind: "history-rewritten", preserveTip: TIP, lastKnownRemoteTip: REMOTE }),
    ).toEqual({ action: "quarantine", reason: "history-rewritten", tip: TIP });

    expect(
      decideKeepAfterAgentRead({ kind: "branch-renamed", preserveTip: TIP, lastKnownRemoteTip: REMOTE }),
    ).toEqual({ action: "quarantine", reason: "branch-renamed", tip: TIP });

    expect(
      decideKeepAfterAgentRead({ kind: "branch-renamed", preserveTip: null, lastKnownRemoteTip: REMOTE }),
    ).toEqual({ action: "none" });
  });

  it("forgets kept commits only after a pushed or up-to-date publish", () => {
    expect(shouldForgetKeptAfterPublish({ status: "pushed" })).toBe(true);
    expect(shouldForgetKeptAfterPublish({ status: "up-to-date" })).toBe(true);
    expect(shouldForgetKeptAfterPublish({ status: "rejected", code: "remote-unreachable", detail: "offline" })).toBe(false);
    expect(shouldForgetKeptAfterPublish({ status: "rejected", code: "history-rewritten", detail: "rewrote" })).toBe(false);
  });
});

describe("planLeftover", () => {
  const leftover = { kept: KEPT, leftover: TIP, keptInLeftover: false, leftoverInKept: false };

  it("keeps leftover commits when nothing else is kept or they extend kept commits", () => {
    expect(planLeftover({ ...leftover, kept: null })).toBe("keep-leftover");
    expect(planLeftover({ ...leftover, keptInLeftover: true })).toBe("keep-leftover");
  });

  it("does nothing when kept commits already contain leftover commits", () => {
    expect(planLeftover({ ...leftover, leftoverInKept: true })).toBe("already-kept");
  });

  it("stops when kept and leftover commits diverged", () => {
    expect(planLeftover(leftover)).toBe("stop");
  });
});
