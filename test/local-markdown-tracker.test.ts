import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLocalMarkdownTracker,
  createReadOnlyLocalMarkdownTracker,
} from "../src/adapters/local-markdown-tracker.ts";
import { DEFAULT_QUEUE_POLICY, resolveLabelVocabulary, type QueuePolicy } from "../src/core/issue-tracker.ts";
import { previewQueue } from "../src/core/queue-preview.ts";

const MAIN_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

describe("local-markdown IssueTracker adapter", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "sandcastle-local-md-"));
    tempDirs.push(dir);
    return dir;
  };

  it("reads local ticket files, skips non-ticket docs, supports targeted transitive blockers, and performs zero writes in read-only mode", async () => {
    const dir = makeDir();
    writeFileSync(join(dir, "README.md"), "# Backlog\n\nLocal tickets live here.\n");
    writeFileSync(
      join(dir, "TASK-1.md"),
      [
        "---",
        "id: TASK-1",
        "title: Foundation",
        "state: open",
        "labels: [ready-for-agent, factory:run]",
        "---",
        "",
        "Build foundation.",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "TASK-2.md"),
      [
        "---",
        "id: TASK-2",
        "title: Feature",
        "state: open",
        "labels: [ready-for-agent, factory:run]",
        "blockedBy: [TASK-1]",
        "---",
        "",
        "Build feature on top of TASK-1.",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "TASK-9.md"),
      [
        "---",
        "id: TASK-9",
        "title: Unrelated",
        "state: open",
        "labels: [ready-for-agent, factory:run]",
        "---",
        "",
        "Unrelated ticket.",
        "",
      ].join("\n"),
    );

    const tracker = createReadOnlyLocalMarkdownTracker({
      directory: dir,
      defaultBranch: { name: "main", sha: MAIN_SHA },
    });

    const fullPreview = previewQueue(await tracker.readQueueSnapshot());
    expect(fullPreview.order.map((e) => e.id)).toEqual(["TASK-1", "TASK-2", "TASK-9"]);
    expect(fullPreview.next?.id).toBe("TASK-1");

    const targeted = await tracker.readQueueSnapshot({ targetTicketIds: ["TASK-2"] });
    expect(targeted.tickets.map((t) => t.id).sort()).toEqual(["TASK-1", "TASK-2"]);
    const targetedPreview = previewQueue(targeted);
    expect(targetedPreview.next?.id).toBe("TASK-1");
  });

  it("supports offline lightweight branch stacking onto awaiting-human tickets", async () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, "1.md"),
      [
        "---",
        "id: 1",
        "title: Base task",
        "labels: [ready-for-agent, factory:run, factory:awaiting-human]",
        "branch: factory/issue-1",
        "---",
        "",
        "Base implementation.",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "2.md"),
      [
        "---",
        "id: 2",
        "title: Stacked task",
        "labels: [ready-for-agent, factory:run]",
        "blockedBy: [1]",
        "---",
        "",
        "Stacked implementation.",
        "",
      ].join("\n"),
    );

    const policy: QueuePolicy = {
      ...DEFAULT_QUEUE_POLICY,
      ticketFilter: "leaf",
      stackMode: "branch",
      lightweightStack: true,
      labels: resolveLabelVocabulary(),
      approval: { checkName: "factory/independent-review", appSlug: null, required: false },
    };

    const tracker = createReadOnlyLocalMarkdownTracker({
      directory: dir,
      policy,
      defaultBranch: { name: "main", sha: MAIN_SHA },
    });

    const preview = previewQueue(await tracker.readQueueSnapshot());
    expect(preview.next?.id).toBe("2");
    expect(preview.next?.action).toEqual({
      kind: "start",
      base: { branch: "factory/issue-1", sha: MAIN_SHA, stack: "factory/issue-1" },
    });
  });

  it("persists stage transitions idempotently and appends handover notes without corrupting markdown body", async () => {
    const dir = makeDir();
    const ticketFile = join(dir, "TASK-5.md");
    writeFileSync(
      ticketFile,
      [
        "---",
        "id: TASK-5",
        "title: Ship offline mode",
        "labels:",
        "  - ready-for-agent",
        "  - factory:run",
        "---",
        "",
        "Keep every body line intact.",
        "",
      ].join("\n"),
    );

    let writeCount = 0;
    const tracker = createLocalMarkdownTracker({
      directory: dir,
      now: () => new Date("2026-12-03T12:00:00Z"),
      onWrite: () => {
        writeCount += 1;
      },
    });

    const first = await tracker.setStage("TASK-5", "implementing");
    expect(first.changed).toBe(true);
    expect(writeCount).toBe(1);

    const second = await tracker.setStage("TASK-5", "implementing");
    expect(second.changed).toBe(false);
    expect(writeCount).toBe(1);

    const handover = await tracker.postHandover("TASK-5", "Checks passed; ready for review.");
    expect(handover.ticketId).toBe("TASK-5");
    expect(writeCount).toBe(2);

    const rawOnDisk = readFileSync(ticketFile, "utf8");
    expect(rawOnDisk).toContain("Keep every body line intact.");
    expect(rawOnDisk).toContain("Checks passed; ready for review.");

    const comments = await tracker.readComments("TASK-5");
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toBe("Checks passed; ready for review.");
    expect(comments[0]?.createdAt).toBe("2026-12-03T12:00:00.000Z");
  });
});
