/**
 * Atomic filesystem-backed `CheckpointStore` adapter.
 *
 * Persists versioned checkpoint JSON files under a dedicated directory using
 * write-temp-then-rename so a crash mid-write never leaves a half-written file.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseCheckpointRecord,
  type CheckpointRecord,
  type CheckpointStore,
} from "../core/checkpoint.ts";
import type { TicketId } from "../core/dependency-graph.ts";

const sanitizeSegment = (value: string): string =>
  value.replace(/[^A-Za-z0-9._-]/g, "_").replace(/\.{2,}/g, "_");

export interface FileCheckpointStore extends CheckpointStore {
  readonly directory: string;
  readonly pathFor: (repositoryId: string, ticketId: TicketId) => string;
}

export const createFileCheckpointStore = (directory: string): FileCheckpointStore => {
  const pathFor = (repositoryId: string, ticketId: TicketId): string =>
    join(directory, `${sanitizeSegment(repositoryId)}__${sanitizeSegment(ticketId)}.checkpoint.json`);

  return {
    directory,
    pathFor,
    load: (repositoryId, ticketId) => {
      const target = pathFor(repositoryId, ticketId);
      if (!existsSync(target)) return Promise.resolve(null);
      const rawText = readFileSync(target, "utf8");
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch (error) {
        return Promise.reject(
          new Error(`Corrupt checkpoint file at ${target}: ${error instanceof Error ? error.message : String(error)}`),
        );
      }
      const validated = parseCheckpointRecord(parsedJson);
      if (!validated.ok) {
        return Promise.reject(new Error(`Invalid checkpoint at ${target}: ${validated.reason}`));
      }
      return Promise.resolve(validated.record);
    },
    save: (record: CheckpointRecord) => {
      mkdirSync(directory, { recursive: true });
      const target = pathFor(record.repositoryId, record.ticketId);
      const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, target);
      return Promise.resolve();
    },
    clear: (repositoryId, ticketId) => {
      const target = pathFor(repositoryId, ticketId);
      rmSync(target, { force: true });
      return Promise.resolve();
    },
  };
};
