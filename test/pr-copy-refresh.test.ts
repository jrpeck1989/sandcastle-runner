import { describe, expect, it } from "vitest";
import { refreshRunnerOwnedCopy } from "../src/core/pr-copy-refresh.ts";
import {
  CHANGED_FILES_DETAILS_SUMMARY,
  finalizeLlmPrCopy,
  generateDeterministicPrCopy,
  REVIEW_RECORD_SUMMARY,
  type DeterministicPrCopyInput,
} from "../src/core/pr-copywriter.ts";

const OLD = { base: "a".repeat(40), head: "b".repeat(40) };
const NEW = { base: "c".repeat(40), head: "d".repeat(40) };

const contextFor = ({ base, head }: typeof OLD, overrides: Partial<DeterministicPrCopyInput> = {}): DeterministicPrCopyInput => ({
  ticket: { id: "42", displayId: "#42", title: "Greet people", body: "Spec" },
  branch: "factory/issue-42",
  base: { branch: "main", sha: base },
  headSha: head,
  diff: { baseBranch: "main", baseSha: base, headSha: head, diffStat: " src/a.ts | 5 +++++", diff: "", changedFiles: ["src/a.ts"], commitMessages: ["Greet"] },
  checkCommand: "npm run check",
  check: { status: "passed" },
  review: {
    status: "approved",
    fixCyclesRun: 0,
    maxFixCycles: 3,
    maxReviewParseRetries: 2,
    remainingFindings: [],
    rounds: [
      {
        round: 1,
        stage: "review",
        baseSha: base,
        headSha: head,
        reviewerHarness: "codex",
        reviewerModelId: "reviewer-model",
        parseAttempts: 1,
        verdict: {
          verdict: "approve",
          approved: true,
          summary: "Looks good.\n\n## Checks\n\n```\nleft open",
          findings: [],
          priorFindings: [],
          outstandingFindings: [],
          accountingIssues: [],
        },
        accountingIssues: [],
        outstandingCount: 0,
      },
    ],
  },
  approval: {
    repositoryId: "example-org/example-repo",
    ticketId: "42",
    branch: "factory/issue-42",
    baseBranch: "main",
    baseSha: base,
    headSha: head,
    policyDigest: "e".repeat(64),
    reviewerHarness: "codex",
    reviewerModelId: "reviewer-model",
    reviewerUnderlyingModel: "reviewer-model",
    implementerHarness: "claude-code",
    implementerModelId: "writer-model",
    implementerUnderlyingModel: "writer-model",
    distinctReviewerVerified: true,
    approvedRound: 1,
    fixCyclesRun: 0,
    approvedAt: "2026-12-18T00:00:00.000Z",
  },
  runUrl: `https://github.com/example-org/example-repo/actions/runs/${head === OLD.head ? "1" : "2"}`,
  ...overrides,
});

const written = finalizeLlmPrCopy(
  {
    title: "Greet people (#42)",
    body: [
      "## Why", "", "Nobody was greeted. Ref: #42.", "", "## What shipped", "", "- People are greeted.", "",
      "## Checks", "", "- Not checked: the wording in other languages.", "",
      "## Test it yourself", "", "Covered by `npm run check`.", "", "## Decisions needed", "", "None.", "", "## Risk", "", "**Door:** two-way.",
    ].join("\n"),
  },
  contextFor(OLD),
).body;
const runnerBody = generateDeterministicPrCopy(contextFor(NEW)).body;

const count = (text: string, part: string): number => text.split(part).length - 1;

/** Refreshes twice, and checks what must hold for every body. */
const refresh = (liveBody: string, options: { readonly runnerBody?: string; readonly maxChars?: number } = {}): string => {
  const input = { runnerBody, ...options };
  const once = refreshRunnerOwnedCopy({ liveBody, ...input });
  expect(refreshRunnerOwnedCopy({ liveBody: once, ...input })).toBe(once);
  return once;
};

const expectCurrent = (body: string): void => {
  expect(count(body, `<summary>${CHANGED_FILES_DETAILS_SUMMARY}</summary>`)).toBe(1);
  expect(count(body, `<summary>${REVIEW_RECORD_SUMMARY}</summary>`)).toBe(1);
  expect(count(body, "(verified on `ddddddd` against `main` @ `ccccccc`)")).toBe(1);
  expect(body).toContain(NEW.head);
  expect(body).not.toContain("bbbbbbb");
  expect(body).not.toContain("aaaaaaa");
};

describe("refreshRunnerOwnedCopy", () => {
  it("replaces only the evidence in an untouched description", () => {
    const body = refresh(written);
    expectCurrent(body);
    expect(body).toBe(finalizeLlmPrCopy({ title: "t", body: written.split("\n\n<details>")[0] ?? "" }, contextFor(NEW)).body);
    expect(body).toContain("- Not checked: the wording in other languages.");
    expect(body).toContain("actions/runs/2");
    expect(body).not.toContain("actions/runs/1");
  });

  it("keeps a person's edits everywhere outside the runner's parts", () => {
    const live = written
      .replace("Nobody was greeted.", "Nobody was greeted, says @sam. Closes #12.")
      .replace("- Not checked:", "- I tried it on a phone.\n- Not checked:")
      .replace("yes).\n", "yes). I read it as well.\n  And again.\n")
      .replace("**Door:** two-way.", "**Door:** two-way.\n\n## Screenshots\n\n![one](https://example.com/1.png)");
    const body = refresh(`${live}\n\nA last word.`);
    expectCurrent(body);
    for (const text of ["says @sam. Closes #12.", "- I tried it on a phone.\n", "yes). I read it as well.\n  And again.\n", "## Screenshots\n\n![one]", "</details>\n\nA last word."]) {
      expect(body).toContain(text);
    }
  });

  it("keeps CRLF line endings, and leaves no line behind with another ending", () => {
    const body = refresh(written.replaceAll("\n", "\r\n"));
    expectCurrent(body);
    expect(body.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
    expect(body.replaceAll("\r\n", "\n")).toBe(refresh(written));
  });

  it("adds everything to a description that a person rewrote", () => {
    const body = refresh("I rewrote all of this.\r\n\r\nReally.\r\n");
    expectCurrent(body);
    expect(body.startsWith("I rewrote all of this.\r\n\r\nReally.\r\n\r\n## Checks\r\n\r\n- `npm run check`")).toBe(true);
    expectCurrent(refresh(""));
  });

  it("adds evidence under a Checks heading whose bullets were rewritten", () => {
    const body = refresh("## Checks\nAll fine, trust me.\n\n## Risk\n\nLow.");
    expectCurrent(body);
    expect(body).toMatch(/^## Checks\n\n- `npm run check`.*\n- Independent review.*\n- Pipeline run.*\n\nAll fine, trust me\.\n\n## Risk\n\nLow\.\n\n<details>/);
  });

  it("refreshes evidence under a renamed heading, and puts back a bullet that was removed", () => {
    const live = written.replace("## Checks", "## Verification").replace(/^- Independent review.*\n/m, "");
    const body = refresh(live);
    expectCurrent(body);
    expect(body.split("<details>")[0]).not.toContain("## Checks");
    expect(count(body, "- Independent review —")).toBe(1);
  });

  it("puts a removed Checks section in front of the runner's blocks", () => {
    const body = refresh(written.replace(/## Checks[\s\S]*?(?=## Test)/, ""));
    expectCurrent(body);
    expect(body.indexOf("## Checks")).toBeGreaterThan(body.indexOf("## Risk"));
    expect(body.indexOf("## Checks")).toBeLessThan(body.indexOf("<details>"));
  });

  it("collapses duplicates of its own parts into one", () => {
    expectCurrent(refresh(`${written}\n\n${written}`));
  });

  it("ignores its own markers inside fenced code and comments", () => {
    const quoted = "## Checks\n\n- `npm run check` — **passed** (verified on `1234567` against `main` @ `7654321`).";
    const block = `<details>\n<summary>${REVIEW_RECORD_SUMMARY}</summary>\n\nAn example\n\n</details>`;
    for (const [open, close] of [["````md", "````"], ["~~~", "~~~"], ["<!--", "-->"]] as const) {
      const example = `${open}\n${quoted}\n\n${block}\n${close}`;
      const body = refresh(`${example}\n\n${written}`);
      expect(body.startsWith(example)).toBe(true);
      expectCurrent(body.slice(example.length));
    }
  });

  it("closes code or a comment that was left open before it adds anything", () => {
    expect(refresh("Try:\n\n```sh\nnpm test")).toContain("npm test\n```\n\n## Checks");
    expect(refresh("Hidden:\n\n<!-- note")).toContain("<!-- note\n-->\n\n## Checks");
  });

  it("keeps a block that a person nested in a runner block, and text right behind it", () => {
    const nested = "<details>\n<summary>My notes</summary>\n\nMine\n\n</details>";
    const body = refresh(written.replace("### Changed files", `${nested}\n\n### Changed files`).replace(/<\/details>$/, "</details> Bye."));
    expectCurrent(body);
    expect(body).toContain(`\n${nested}\n`);
    expect(body).toContain("Bye.");
  });

  it("leaves a block alone when its summary was edited or its end is missing", () => {
    const renamed = refresh(written.replace(REVIEW_RECORD_SUMMARY, "What the reviewer said"));
    expect(renamed).toContain("<summary>What the reviewer said</summary>");
    expect(count(renamed, `<summary>${REVIEW_RECORD_SUMMARY}</summary>`)).toBe(1);

    const openEnded = `${written.replace(/<\/details>$/, "")}Text behind it.`;
    const body = refresh(openEnded);
    expect(body).toContain("Text behind it.");
    expect(body).toContain(NEW.head);
  });

  it("drops a stale run link when this run has none", () => {
    const withoutRun = generateDeterministicPrCopy(contextFor(NEW, { runUrl: "" })).body;
    expect(refresh(written, { runnerBody: withoutRun })).not.toContain("Pipeline run");
  });

  it("finds the check bullet of a command with several lines again", () => {
    const checkCommand = "npm ci\nnpm test";
    const live = generateDeterministicPrCopy(contextFor(OLD, { checkCommand })).body;
    const body = refresh(live, { runnerBody: generateDeterministicPrCopy(contextFor(NEW, { checkCommand })).body });
    expect(body).toContain("- `npm ci; npm test` — **passed** (verified on `ddddddd`");
    expect(body).not.toContain("verified on `bbbbbbb`");
  });

  it("shortens and then drops its own blocks to fit, and never a person's text", () => {
    const own = "A person's text. ".repeat(200);
    const live = written.replace("Nobody was greeted.", own);
    const full = refresh(live).length;
    for (let maxChars = full; maxChars > own.length + 1_200; maxChars -= 97) {
      const body = refresh(live, { maxChars });
      expect(body.length).toBeLessThanOrEqual(maxChars);
      expect(body).toContain(own);
      expect(body).toContain("verified on `ddddddd`");
      expect(body).not.toContain(OLD.head);
    }
    expect(refresh(live, { maxChars: 100 })).toContain(own);
  });

  it("shortens a long review record first, and closes the code it cuts through", () => {
    const context = contextFor(NEW);
    const [round] = context.review.rounds;
    if (round?.verdict == null) throw new Error("the fixture has one verdict");
    const summary = `Long:\n\n\`\`\`\n${"a line of output\n".repeat(150)}`;
    const long = { ...context, review: { ...context.review, rounds: [{ ...round, verdict: { ...round.verdict, summary } }] } };
    const input = { runnerBody: generateDeterministicPrCopy(long).body };
    const full = refresh(written, input);
    const body = refresh(written, { ...input, maxChars: full.length - 1_000 });
    expect(body.length).toBeLessThanOrEqual(full.length - 1_000);
    expect(body).toMatch(/a line of output\n```\n\n… \(truncated\)\n\n<\/details>$/);
    expect(body).toContain("### Diff stat");
  });

  it("refreshes both old 'commit(s) ahead of base' and new 'work commit(s)' PR bodies cleanly", () => {
    const legacyLive = written
      .replace(`- Reviewed head commit: \`${OLD.head}\` (1 work commit(s))`, `- Reviewed head commit: \`${OLD.head}\` (1 commit(s) ahead of base)`)
      .replace(
        "Covered by `npm run check`.",
        [
          "About 1 minute. Start with `git fetch origin && git checkout factory/issue-42`.",
          "",
          "### Command line",
          "",
          "1. `node ./greet.js` (Not run by the author — PR writer is read-only.)",
          "   Expect: prints hello.",
        ].join("\n"),
      );

    const refreshedFromLegacy = refresh(legacyLive);
    expectCurrent(refreshedFromLegacy);
    expect(refreshedFromLegacy).toContain(`- Reviewed head commit: \`${NEW.head}\` (1 work commit(s))`);
    expect(refreshedFromLegacy).not.toContain("commit(s) ahead of base");
    expect(refreshedFromLegacy).toContain("1. `node ./greet.js` (Not run by the author — PR writer is read-only.)");

    const modernLive = finalizeLlmPrCopy(
      {
        title: "Greet people (#42)",
        body: [
          "## Why", "", "Nobody was greeted. Ref: #42.", "", "## What shipped", "", "- People are greeted.", "",
          "## Checks", "", "- Not checked: the wording in other languages.", "",
          "## Test it yourself", "",
          "About 1 minute. Start with `git fetch origin && git checkout factory/issue-42`. Manual steps below were not run by the author.",
          "", "### Command line", "", "1. `node ./greet.js`", "   Expect: prints hello.", "",
          "## Decisions needed", "", "None.", "", "## Risk", "", "**Door:** two-way.",
        ].join("\n"),
      },
      contextFor(OLD),
    ).body;

    const refreshedFromModern = refresh(modernLive);
    expectCurrent(refreshedFromModern);
    expect(refreshedFromModern).toContain(`- Reviewed head commit: \`${NEW.head}\` (1 work commit(s))`);
    expect(refreshedFromModern).toContain("Manual steps below were not run by the author.");
    expect(refreshedFromModern).toContain("1. `node ./greet.js`\n   Expect: prints hello.");
  });
});
