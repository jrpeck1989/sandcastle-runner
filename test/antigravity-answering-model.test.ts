import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withAnsweringModelReport } from "../src/adapters/antigravity-answering-model.ts";

const bytesField = (field: number, body: Uint8Array): Buffer => {
  const varint = (value: number): number[] => (value < 128 ? [value] : [(value % 128) + 128, ...varint(Math.floor(value / 128))]);
  return Buffer.from([...varint(field * 8 + 2), ...varint(body.length), ...body]);
};

/** A `gen_metadata` row: field 1.19 is the served model, field 3.28 the requested one. */
const generation = (served: string | undefined, requested: string): Buffer =>
  Buffer.concat([
    bytesField(
      1,
      Buffer.concat([Buffer.from([8, 200, 1]), ...(served === undefined ? [] : [bytesField(19, Buffer.from(served))])]),
    ),
    bytesField(3, bytesField(28, Buffer.from(requested))),
  ]);

describe("withAnsweringModelReport", () => {
  let home: string;
  let store: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "agy-store-"));
    store = join(home, ".gemini/antigravity-cli/conversations");
    mkdirSync(store, { recursive: true });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  /**
   * `agy` writes its store while it runs, but these fixtures exist beforehand. Date them ahead, or a
   * clock second ticking over before the run starts makes the reader skip them as leftovers.
   */
  const markWrittenDuringRun = (path: string): void => {
    const soon = Date.now() / 1_000 + 60;
    utimesSync(path, soon, soon);
  };

  const writeConversation = (id: string, rows: readonly Buffer[]): string => {
    const path = join(store, `${id}.db`);
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))");
    rows.forEach((data, idx) => db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(idx, data));
    db.close();
    markWrittenDuringRun(path);
    return path;
  };

  const run = (command: string, path = process.env.PATH ?? ""): { readonly exitCode: number; readonly events: unknown[] } => {
    const script = `${withAnsweringModelReport(command)}\n`;
    let stdout: string;
    let exitCode = 0;
    try {
      stdout = execFileSync("/bin/sh", ["-c", script], { env: { HOME: home, PATH: path }, encoding: "utf8" });
    } catch (error) {
      const failed = error as { status: number; stdout: string };
      exitCode = failed.status;
      stdout = failed.stdout;
    }
    return { exitCode, events: stdout.split("\n").filter(Boolean).map((line): unknown => JSON.parse(line)) };
  };

  it("reports the model Gemini served for every reply, never the requested one", () => {
    writeConversation("c-1", [
      generation("gemini-4-neon", "gemini-4-neon-high"),
      generation("gemini-4-flash", "gemini-4-neon-high"),
      generation("gemini-4-neon", "gemini-4-neon-high"),
    ]);
    expect(run("true").events).toEqual([
      { event: "sandcastle.answering_model", conversation_id: "c-1", models: ["gemini-4-neon", "gemini-4-flash"] },
    ]);
  });

  it("reports no model when only the requested one was recorded", () => {
    writeConversation("c-1", [generation(undefined, "gemini-4-neon-high")]);
    expect(run("true").events).toEqual([{ event: "sandcastle.answering_model", conversation_id: "c-1", models: [] }]);
  });

  it("ignores conversations left over from earlier runs", () => {
    const old = writeConversation("c-old", [generation("gemini-4-neon", "x")]);
    utimesSync(old, 1_000, 1_000);
    expect(run("true").events).toEqual([]);
  });

  it("says why when the store is missing, unreadable, or Node is not installed", () => {
    writeFileSync(join(store, "c-bad.db"), "not a database");
    markWrittenDuringRun(join(store, "c-bad.db"));
    expect(run("true").events).toEqual([
      { event: "sandcastle.answering_model", conversation_id: "c-bad", error: expect.stringContaining("could not read") as string },
    ]);

    rmSync(store, { recursive: true });
    expect(run("true").events).toEqual([
      { event: "sandcastle.answering_model", error: expect.stringContaining("could not read") as string },
    ]);

    // A PATH holding only `date`, so `node` cannot be found.
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "date"), "#!/bin/sh\necho 0\n");
    chmodSync(join(bin, "date"), 0o755);
    expect(run("true", bin).events).toEqual([
      { event: "sandcastle.answering_model", error: expect.stringContaining("Node.js is not installed") as string },
    ]);
  });

  it("keeps the exit code of agy", () => {
    expect(run("(exit 3)").exitCode).toBe(3);
    expect(run("true").exitCode).toBe(0);
  });
});
