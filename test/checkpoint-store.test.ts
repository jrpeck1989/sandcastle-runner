import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFileCheckpointStore } from "../src/adapters/checkpoint-store.ts";
import { CHECKPOINT_SCHEMA_VERSION, type CheckpointRecord } from "../src/core/checkpoint.ts";

const makeRecord = (overrides: Partial<CheckpointRecord> = {}): CheckpointRecord => ({
  schemaVersion: CHECKPOINT_SCHEMA_VERSION,
  repositoryId: "example-org/greeting-tools",
  ticketId: "7",
  branch: "factory/issue-7",
  baseBranch: "main",
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  policyDigest: "c".repeat(64),
  stage: "implemented",
  round: 0,
  runId: "run-1",
  attempt: 1,
  updatedAt: "2026-12-17T00:00:00.000Z",
  ...overrides,
});

describe("createFileCheckpointStore", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists, reloads, overwrites atomically, and clears versioned checkpoints on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sandcastle-cp-"));
    dirs.push(dir);
    const store = createFileCheckpointStore(dir);

    expect(await store.load("example-org/greeting-tools", "7")).toBeNull();

    const first = makeRecord();
    await store.save(first);
    expect(await store.load("example-org/greeting-tools", "7")).toEqual(first);

    const updated = makeRecord({ stage: "verified", checkStatus: "passed", attempt: 2 });
    await store.save(updated);
    expect(await store.load("example-org/greeting-tools", "7")).toEqual(updated);

    await store.clear("example-org/greeting-tools", "7");
    expect(await store.load("example-org/greeting-tools", "7")).toBeNull();
  });

  it("throws a clear error when a persisted checkpoint file is corrupt or has an unsupported schemaVersion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sandcastle-cp-corrupt-"));
    dirs.push(dir);
    const store = createFileCheckpointStore(dir);

    const valid = makeRecord();
    await store.save(valid);
    const path = store.pathFor("example-org/greeting-tools", "7");
    writeFileSync(path, JSON.stringify({ ...valid, schemaVersion: 42 }), "utf8");

    await expect(store.load("example-org/greeting-tools", "7")).rejects.toThrow(/unsupported checkpoint schemaVersion/i);
  });
});
