import { describe, expect, it } from "vitest";
import {
  assessBaseRecord,
  baseRecordMessage,
  classifyAgentBranch,
  factoryBranch,
  parseBaseRecord,
  planBranch,
  sameBaseRecord,
  selectBaseRecord,
  type BranchCommit,
  type BranchFacts,
} from "../src/core/issue-branch.ts";

const OLD_BASE = "0".repeat(40);
const MAIN = "a".repeat(40);
const MOVED = "b".repeat(40);
const TIP = "c".repeat(40);
const OTHER = "d".repeat(40);
const RECORD_SHA = "1".repeat(40);
const FORGED_SHA = "2".repeat(40);

const commit = (overrides: Partial<BranchCommit> & { message: string }): BranchCommit => ({
  sha: RECORD_SHA,
  parents: [MAIN],
  ...overrides,
});

describe("factoryBranch and base record", () => {
  it("builds default and custom-prefix issue branch names", () => {
    expect(factoryBranch("7")).toBe("factory/issue-7");
    expect(factoryBranch("42", "sandcastle/issue-")).toBe("sandcastle/issue-42");
  });

  it("round-trips the issue, base branch, and base commit through a commit message", () => {
    const record = { ticketId: "7", branch: "main", sha: MAIN };
    const message = baseRecordMessage(record);
    expect(message.split("\n")[0]).toBe("Start factory work on #7");
    expect(message).toContain("Factory-Base-Branch: main");
    expect(message).toContain(`Factory-Base-Commit: ${MAIN}`);
    expect(parseBaseRecord(message)).toEqual(record);
    expect(sameBaseRecord(record, { ticketId: "7", branch: "main", sha: MAIN })).toBe(true);
    expect(sameBaseRecord(record, { ticketId: "8", branch: "main", sha: MAIN })).toBe(false);
    expect(sameBaseRecord(null, record)).toBe(false);
  });
});

const RECORD = { ticketId: "7", branch: "main", sha: MAIN };
const TRAILERS = `Factory-Issue: 7\nFactory-Base-Branch: main\nFactory-Base-Commit: ${MAIN}`;

describe("parseBaseRecord", () => {
  it("reads a record a person wrote by hand with the same subject and trailers", () => {
    expect(parseBaseRecord(`Start factory work on #7\n\n${TRAILERS}\n`)).toEqual(RECORD);
    expect(
      parseBaseRecord(`Start factory work on #7\n\nRestacked by hand.\n\n${TRAILERS}\nSigned-off-by: A Maintainer <a@example.invalid>`),
    ).toEqual(RECORD);
  });

  it.each([
    ["no trailers", "Add a feature"],
    ["a short commit hash", "Start factory work on #7\n\nFactory-Issue: 7\nFactory-Base-Branch: main\nFactory-Base-Commit: abc1234"],
    ["a repeated field", `Start factory work on #7\n\nFactory-Issue: 7\nFactory-Issue: 8\nFactory-Base-Branch: main\nFactory-Base-Commit: ${MAIN}`],
    ["a branch with spaces", `Start factory work on #7\n\nFactory-Issue: 7\nFactory-Base-Branch: main branch\nFactory-Base-Commit: ${MAIN}`],
    ["another subject", `Add greeting.sh\n\n${TRAILERS}`],
    ["a subject for another issue", `Start factory work on #8\n\n${TRAILERS}`],
    ["the fields quoted in the body, not in the last paragraph", `Start factory work on #7\n\n${TRAILERS}\n\nCopied from the first commit.`],
    ["the fields mixed with ordinary text", `Start factory work on #7\n\nNotes for the reviewer\n${TRAILERS}`],
    ["the fields in the subject paragraph", `Start factory work on #7\n${TRAILERS}`],
  ])("returns null for %s", (_name, message) => {
    expect(parseBaseRecord(message)).toBeNull();
  });
});

describe("full ticket IDs", () => {
  const messageFor = (subject: string, trailer: string): string =>
    [
      `Start factory work on ${subject}`,
      "",
      "The factory branched from the base below. It stops, and overwrites",
      "nothing, if a later run would choose a different base.",
      "",
      `Factory-Issue: ${trailer}`,
      "Factory-Base-Branch: main",
      `Factory-Base-Commit: ${MAIN}`,
      "",
    ].join("\n");

  it.each([
    ["a GitHub issue number, unchanged byte for byte", "250", "factory/issue-250", messageFor("#250", "250")],
    ["a Linear identifier, with its team key", "ENG-250", "factory/issue-ENG-250", messageFor("ENG-250", "ENG-250")],
  ])("names the branch and writes the base marker for %s", (_name, ticketId, branch, message) => {
    expect(factoryBranch(ticketId)).toBe(branch);
    expect(baseRecordMessage({ ticketId, branch: "main", sha: MAIN })).toBe(message);
    expect(parseBaseRecord(message)).toEqual({ ticketId, branch: "main", sha: MAIN });
  });

  it.each([
    ["a prefixed ID written like an issue number", messageFor("#ENG-250", "ENG-250")],
    ["an issue number written like a prefixed ID", messageFor("250", "250")],
    ["a subject that dropped the team key", messageFor("#250", "ENG-250")],
    ["a subject for the same number in another team", messageFor("OPS-250", "ENG-250")],
    ["an ID with a slash", messageFor("ENG/250", "ENG/250")],
    ["an ID with a space", messageFor("ENG 250", "ENG 250")],
    ["an ID that starts with punctuation", messageFor("-250", "-250")],
    ["an ID that is too long", messageFor("R".repeat(65), "R".repeat(65))],
    ["an ID git cannot use in a branch name", messageFor("ENG..250", "ENG..250")],
  ])("reads no base marker from %s", (_name, message) => {
    expect(parseBaseRecord(message)).toBeNull();
  });

  it.each(["", "#250", "ENG 250", "ENG/250", "-250", "ENG-250\nFactory-Issue: 7", "R".repeat(65), "ENG..250", "ENG.lock", "ENG."])(
    "refuses to name a branch or write a base marker for the malformed ID %j",
    (ticketId) => {
      expect(() => factoryBranch(ticketId)).toThrow("not a valid ticket ID");
      expect(() => baseRecordMessage({ ticketId, branch: "main", sha: MAIN })).toThrow("not a valid ticket ID");
    },
  );
});

describe.each(["7", "ENG-250"])("drift and tampering on the branch of ticket %s", (ticketId) => {
  const branch = `factory/issue-${ticketId}`;
  const record = { ticketId, branch: "main", sha: MAIN };
  const base = { branch: "main", sha: MAIN };
  const plan = (firstParentCommits: readonly BranchCommit[], overrides: Partial<BranchFacts> = {}, containsBase = true) =>
    planBranch({
      ticketId,
      base,
      baseTip: MAIN,
      existing: {
        tip: TIP,
        containsBase,
        assessment: assessBaseRecord({
          base,
          firstParentCommits,
          allCommitsAfterBase: firstParentCommits,
          tipContainsSelectedBase: containsBase,
        }),
      },
      ...overrides,
    });
  const marker = commit({ message: baseRecordMessage(record) });

  it("creates, then resumes, the branch with the full ID", () => {
    expect(planBranch({ ticketId, base, baseTip: MAIN, existing: null })).toEqual({ kind: "create", ticketId, branch, base });
    expect(plan([marker])).toEqual({ kind: "resume", ticketId, branch, base, tip: TIP });
  });

  it("blocks base drift, rewritten history, and a merge commit posing as the marker", () => {
    expect(plan([marker], { base: { branch: "main", sha: MOVED }, baseTip: MOVED })).toMatchObject({ kind: "block", branch, code: "base-drift" });
    expect(plan([marker], {}, false)).toMatchObject({ kind: "block", branch, code: "history-rewritten" });
    expect(plan([{ ...marker, parents: [MAIN, OTHER] }])).toMatchObject({ kind: "block", branch, code: "base-record-forged" });
    expect(plan([commit({ message: "Started by hand" })])).toMatchObject({ kind: "block", branch, code: "missing-base-record" });
  });

  it.each(["250", "OPS-250", "8"])("blocks a marker for ticket %s", (other) => {
    const wrong = plan([commit({ message: baseRecordMessage({ ...record, ticketId: other }) })]);
    expect(wrong).toMatchObject({ kind: "block", branch, code: "wrong-issue-record" });
  });
});

it("names both tickets when a branch carries another ticket's marker", () => {
  const reasonFor = (ticketId: string, other: string) => {
    const found = planBranch(facts({ ticketId, existing: existing({ assessment: { status: "valid", record: { ...RECORD, ticketId: other } } }) }));
    return found.kind === "block" ? found.reason : found.kind;
  };
  expect(reasonFor("7", "8")).toBe("factory/issue-7 carries a base record for #8, not #7");
  expect(reasonFor("ENG-250", "250")).toBe("factory/issue-ENG-250 carries a base record for #250, not ENG-250");
});

describe("assessBaseRecord and merge-commit forgery rejection", () => {
  const realRecord = commit({ sha: RECORD_SHA, parents: [MAIN], message: baseRecordMessage(RECORD) });

  it("accepts a genuine single-parent base record commit directly on top of its recorded base", () => {
    const assessment = assessBaseRecord({
      base: { branch: "main", sha: MAIN },
      firstParentCommits: [realRecord, commit({ sha: TIP, parents: [RECORD_SHA], message: "Add a failing test" })],
      allCommitsAfterBase: [realRecord, commit({ sha: TIP, parents: [RECORD_SHA], message: "Add a failing test" })],
      tipContainsSelectedBase: true,
    });
    expect(assessment).toEqual({ status: "valid", record: RECORD });
    expect(selectBaseRecord([realRecord, commit({ sha: TIP, parents: [RECORD_SHA], message: "Add a failing test" })])).toEqual(RECORD);
  });

  it("ignores a later commit that copies the base record with another base", () => {
    const copy = commit({ sha: FORGED_SHA, parents: [TIP], message: baseRecordMessage({ ...RECORD, sha: MOVED }) });
    const assessment = assessBaseRecord({
      base: { branch: "main", sha: MAIN },
      firstParentCommits: [realRecord, commit({ sha: TIP, parents: [RECORD_SHA], message: "Add a failing test" }), copy],
      allCommitsAfterBase: [realRecord, commit({ sha: TIP, parents: [RECORD_SHA], message: "Add a failing test" }), copy],
      tipContainsSelectedBase: true,
    });
    expect(assessment).toEqual({ status: "valid", record: RECORD });
  });

  it("rejects a merge commit masquerading as the first base-record commit", () => {
    const forgedMerge = commit({
      sha: FORGED_SHA,
      parents: [OLD_BASE, MAIN],
      message: baseRecordMessage(RECORD),
    });
    const assessment = assessBaseRecord({
      base: { branch: "main", sha: MAIN },
      firstParentCommits: [forgedMerge],
      allCommitsAfterBase: [forgedMerge],
      tipContainsSelectedBase: true,
    });
    expect(assessment).toMatchObject({ status: "forged", reason: expect.stringContaining("merge commit") as string });
  });

  it("rejects an orphan commit claiming a recorded base commit", () => {
    const orphan = commit({
      sha: FORGED_SHA,
      parents: [],
      message: baseRecordMessage(RECORD),
    });
    const assessment = assessBaseRecord({
      base: { branch: "main", sha: MAIN },
      firstParentCommits: [orphan, commit({ sha: TIP, parents: [FORGED_SHA, RECORD_SHA], message: "Merge" })],
      allCommitsAfterBase: [orphan, realRecord, commit({ sha: TIP, parents: [FORGED_SHA, RECORD_SHA], message: "Merge" })],
      tipContainsSelectedBase: true,
    });
    expect(assessment).toMatchObject({ status: "forged", reason: expect.stringContaining("single parent") as string });
  });

  it("rejects a base record whose direct parent SHA does not match its Factory-Base-Commit trailer", () => {
    const mismatchedParent = commit({
      sha: FORGED_SHA,
      parents: [OTHER],
      message: baseRecordMessage(RECORD),
    });
    const assessment = assessBaseRecord({
      base: { branch: "main", sha: MAIN },
      firstParentCommits: [mismatchedParent],
      allCommitsAfterBase: [mismatchedParent],
      tipContainsSelectedBase: true,
    });
    expect(assessment).toMatchObject({ status: "forged", reason: expect.stringContaining("direct parent") as string });
  });

  it("rejects a merge commit whose first parent carries a forged record on an older base while the selected base is on a side parent", () => {
    const forgedOnOld = commit({
      sha: FORGED_SHA,
      parents: [OLD_BASE],
      message: baseRecordMessage({ ticketId: "7", branch: "main", sha: OLD_BASE }),
    });
    const mergeCommit = commit({
      sha: TIP,
      parents: [FORGED_SHA, RECORD_SHA],
      message: "Merge real branch onto forged first parent",
    });
    const assessment = assessBaseRecord({
      base: { branch: "main", sha: MAIN },
      firstParentCommits: [forgedOnOld, mergeCommit],
      allCommitsAfterBase: [forgedOnOld, realRecord, mergeCommit],
      tipContainsSelectedBase: true,
    });
    expect(assessment).toMatchObject({ status: "forged", reason: expect.stringContaining("merge") as string });
  });

  it("rejects a merge commit whose first parent swaps the recorded base branch while the real record sits on a side parent", () => {
    const forgedSameSha = commit({
      sha: FORGED_SHA,
      parents: [MAIN],
      message: baseRecordMessage({ ticketId: "7", branch: "wrong-branch", sha: MAIN }),
    });
    const mergeCommit = commit({
      sha: TIP,
      parents: [FORGED_SHA, RECORD_SHA],
      message: "Merge real work under forged base branch record",
    });
    const assessment = assessBaseRecord({
      base: { branch: "main", sha: MAIN },
      firstParentCommits: [forgedSameSha, mergeCommit],
      allCommitsAfterBase: [forgedSameSha, realRecord, mergeCommit],
      tipContainsSelectedBase: true,
    });
    expect(assessment).toMatchObject({ status: "forged", reason: expect.stringContaining("competing base record") as string });
  });

  it("still reads legitimate base drift when main advanced past the recorded base commit", () => {
    const driftedRecord = commit({
      sha: RECORD_SHA,
      parents: [OLD_BASE],
      message: baseRecordMessage({ ticketId: "7", branch: "main", sha: OLD_BASE }),
    });
    const work = commit({ sha: TIP, parents: [RECORD_SHA], message: "Work commit" });
    const assessment = assessBaseRecord({
      base: { branch: "main", sha: MAIN },
      firstParentCommits: [driftedRecord, work],
      allCommitsAfterBase: [driftedRecord, work],
      tipContainsSelectedBase: false,
    });
    expect(assessment).toEqual({ status: "valid", record: { ticketId: "7", branch: "main", sha: OLD_BASE } });
  });

  it("returns missing when the first commit is not a base record or there are no commits", () => {
    expect(
      assessBaseRecord({
        base: { branch: "main", sha: MAIN },
        firstParentCommits: [commit({ sha: TIP, parents: [MAIN], message: "Started by hand" }), realRecord],
        allCommitsAfterBase: [commit({ sha: TIP, parents: [MAIN], message: "Started by hand" }), realRecord],
        tipContainsSelectedBase: true,
      }),
    ).toEqual({ status: "missing" });
    expect(
      assessBaseRecord({
        base: { branch: "main", sha: MAIN },
        firstParentCommits: [],
        allCommitsAfterBase: [],
        tipContainsSelectedBase: true,
      }),
    ).toEqual({ status: "missing" });
  });
});

const facts = (overrides: Partial<BranchFacts> = {}): BranchFacts => ({
  ticketId: "7",
  base: { branch: "main", sha: MAIN },
  baseTip: MAIN,
  existing: null,
  ...overrides,
});

const existing = (overrides: Partial<NonNullable<BranchFacts["existing"]>> = {}): NonNullable<BranchFacts["existing"]> => ({
  tip: TIP,
  assessment: { status: "valid", record: { ticketId: "7", branch: "main", sha: MAIN } },
  containsBase: true,
  ...overrides,
});

describe("planBranch", () => {
  it("creates factory/issue-<number> from the selected base when no branch exists", () => {
    expect(planBranch(facts())).toEqual({ kind: "create", ticketId: "7", branch: "factory/issue-7", base: { branch: "main", sha: MAIN } });
  });

  it("refuses without claiming when the base branch moved after selection", () => {
    const plan = planBranch(facts({ baseTip: MOVED }));
    expect(plan.kind).toBe("refuse");
    expect(plan).toMatchObject({ reason: expect.stringContaining(`main moved from ${MAIN.slice(0, 7)} to ${MOVED.slice(0, 7)}`) as string });
  });

  it("refuses when the base branch is gone", () => {
    expect(planBranch(facts({ baseTip: null }))).toMatchObject({ kind: "refuse", reason: expect.stringContaining("no longer exists") as string });
  });

  it("resumes an existing branch whose recorded base matches the selected base", () => {
    expect(planBranch(facts({ existing: existing() }))).toEqual({
      kind: "resume",
      ticketId: "7",
      branch: "factory/issue-7",
      base: { branch: "main", sha: MAIN },
      tip: TIP,
    });
  });

  it("blocks when a merge commit forged the base record", () => {
    const plan = planBranch(
      facts({
        existing: existing({
          assessment: { status: "forged", reason: "base record commit is a merge commit with 2 parents" },
        }),
      }),
    );
    expect(plan).toMatchObject({
      kind: "block",
      branch: "factory/issue-7",
      code: "base-record-forged",
      reason: expect.stringContaining("forged") as string,
    });
  });

  it("blocks when the recorded base commit or branch differs from the one selected now", () => {
    const drift = planBranch(facts({ base: { branch: "main", sha: MOVED }, baseTip: MOVED, existing: existing() }));
    expect(drift).toMatchObject({ kind: "block", code: "base-drift", branch: "factory/issue-7" });

    const branchDrift = planBranch(facts({ base: { branch: "factory/issue-6", sha: MAIN }, existing: existing() }));
    expect(branchDrift).toMatchObject({ kind: "block", code: "base-drift", reason: expect.stringContaining("factory/issue-6") as string });
  });

  it("blocks when there is no base record, wrong issue, or missing base ancestry", () => {
    expect(planBranch(facts({ existing: existing({ assessment: { status: "missing" } }) }))).toMatchObject({
      kind: "block",
      code: "missing-base-record",
    });
    expect(
      planBranch(facts({ existing: existing({ assessment: { status: "valid", record: { ticketId: "8", branch: "main", sha: MAIN } } }) })),
    ).toMatchObject({ kind: "block", code: "wrong-issue-record" });
    expect(planBranch(facts({ existing: existing({ containsBase: false }) }))).toMatchObject({
      kind: "block",
      code: "history-rewritten",
    });
  });

  it("refuses, not blocks, an existing branch when only the base branch moved mid-run", () => {
    expect(planBranch(facts({ baseTip: MOVED, existing: existing() })).kind).toBe("refuse");
  });
});

describe("classifyAgentBranch", () => {
  it("returns ok when the expected branch exists and keeps startTip on its first-parent chain", () => {
    expect(
      classifyAgentBranch({
        expectedBranch: "factory/issue-7",
        startTip: RECORD_SHA,
        expectedBranchTip: TIP,
        headBranch: "factory/issue-7",
        headTip: TIP,
        keepsStartFirstParent: true,
      }),
    ).toEqual({
      kind: "ok",
      tip: TIP,
    });
  });

  it("classifies branch-renamed and preserves HEAD commits when the expected branch was deleted or renamed", () => {
    expect(
      classifyAgentBranch({
        expectedBranch: "factory/issue-7",
        startTip: RECORD_SHA,
        expectedBranchTip: null,
        headBranch: "agent/renamed-branch",
        headTip: TIP,
        keepsStartFirstParent: false,
      }),
    ).toEqual({
      kind: "branch-renamed",
      actualBranch: "agent/renamed-branch",
      preserveTip: TIP,
    });

    expect(
      classifyAgentBranch({
        expectedBranch: "factory/issue-7",
        startTip: RECORD_SHA,
        expectedBranchTip: null,
        headBranch: "agent/renamed-branch",
        headTip: RECORD_SHA,
        keepsStartFirstParent: false,
      }),
    ).toEqual({
      kind: "branch-renamed",
      actualBranch: "agent/renamed-branch",
      preserveTip: null,
    });
  });

  it("classifies branch-renamed when the expected branch did not advance and HEAD moved to another branch with commits", () => {
    expect(
      classifyAgentBranch({
        expectedBranch: "factory/issue-7",
        startTip: RECORD_SHA,
        expectedBranchTip: RECORD_SHA,
        headBranch: "other-work",
        headTip: TIP,
        keepsStartFirstParent: true,
      }),
    ).toEqual({
      kind: "branch-renamed",
      actualBranch: "other-work",
      preserveTip: TIP,
    });
  });

  it("keeps ok on the expected branch when commits were made on it even if HEAD later switched elsewhere", () => {
    expect(
      classifyAgentBranch({
        expectedBranch: "factory/issue-7",
        startTip: RECORD_SHA,
        expectedBranchTip: TIP,
        headBranch: "elsewhere",
        headTip: OTHER,
        keepsStartFirstParent: true,
      }),
    ).toEqual({
      kind: "ok",
      tip: TIP,
    });
  });

  it("classifies history-rewritten when startTip is no longer on the expected branch's first-parent chain", () => {
    expect(
      classifyAgentBranch({
        expectedBranch: "factory/issue-7",
        startTip: RECORD_SHA,
        expectedBranchTip: FORGED_SHA,
        headBranch: "factory/issue-7",
        headTip: FORGED_SHA,
        keepsStartFirstParent: false,
      }),
    ).toEqual({
      kind: "history-rewritten",
      tip: FORGED_SHA,
      preserveTip: FORGED_SHA,
    });
  });
});
