import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { createLocalMarkdownTracker } from "../src/adapters/local-markdown-tracker.ts";
import { DEFAULT_QUEUE_POLICY } from "../src/core/issue-tracker.ts";
import { loaded } from "../src/core/pull-evidence.ts";
import { runIssueTrackerContractTests, type ContractTicketSeed } from "./contracts/issue-tracker-contract.ts";
import { buildContractPulls } from "./helpers/fake-linear.ts";

const MAIN_SHA = "cccccccccccccccccccccccccccccccccccccccc";
const tempDirs: string[] = [];

afterAll(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const serializeSeedTicket = (seed: ContractTicketSeed): string => {
  const lines: string[] = [
    "---",
    `id: ${seed.id}`,
    `title: ${JSON.stringify(seed.title)}`,
    `state: ${seed.state ?? "open"}`,
  ];
  if (seed.labels.length === 0) {
    lines.push("labels: []");
  } else {
    lines.push("labels:", ...seed.labels.map((l) => `  - ${JSON.stringify(l)}`));
  }
  if (seed.parentId !== undefined && seed.parentId !== null) {
    lines.push(`parent: ${seed.parentId}`);
  }
  if (seed.subIssueCount !== undefined) {
    lines.push(`subIssueCount: ${seed.subIssueCount}`);
  }
  if (seed.blockedBy !== undefined && seed.blockedBy.length > 0) {
    lines.push("blockedBy:", ...seed.blockedBy.map((id) => `  - ${id}`));
  }
  if (seed.blockingOverride !== undefined) {
    if (seed.blockingOverride.length === 0) {
      lines.push("blocking: []");
    } else {
      lines.push("blocking:", ...seed.blockingOverride.map((id) => `  - ${id}`));
    }
  }
  lines.push("---", "", seed.body ?? "");

  if (seed.comments !== undefined && seed.comments.length > 0) {
    lines.push("", "## Comments", "");
    seed.comments.forEach((comment, idx) => {
      const meta = JSON.stringify({
        id: `seed-${idx + 1}`,
        author: comment.author,
        authorIsBot: comment.authorIsBot === true,
        association: comment.association ?? "MEMBER",
        createdAt: comment.createdAt ?? `2026-12-01T00:00:${String(idx + 1).padStart(2, "0")}Z`,
      });
      lines.push(`<!-- sandcastle-comment ${meta} -->`, comment.body, "");
    });
  }
  return `${lines.join("\n")}\n`;
};

runIssueTrackerContractTests("local-markdown", {
  supportsDirectionMismatch: true,
  supportsPullStacks: true,
  supportsPullRequestLinks: false,
  supportsMarkDone: false,
  setup: (seed) => {
    const dir = mkdtempSync(join(tmpdir(), "sandcastle-md-contract-"));
    tempDirs.push(dir);
    for (const ticket of seed.tickets) {
      writeFileSync(join(dir, `${ticket.id}.md`), serializeSeedTicket(ticket), "utf8");
    }

    const policy = {
      ...DEFAULT_QUEUE_POLICY,
      ...seed.policy,
      approval: {
        ...DEFAULT_QUEUE_POLICY.approval,
        ...seed.policy?.approval,
      },
    };
    const pulls = buildContractPulls(seed.pulls, policy, "main", MAIN_SHA);
    let mutations = 0;

    const tracker = createLocalMarkdownTracker({
      directory: dir,
      policy,
      defaultBranch: { name: "main", sha: MAIN_SHA },
      pulls: () => Promise.resolve(loaded(pulls)),
      onWrite: () => {
        mutations += 1;
      },
    });

    return {
      tracker,
      mutationCount: () => mutations,
      defaultBranchName: "main",
      defaultBranchSha: MAIN_SHA,
    };
  },
});
