/**
 * Filesystem-backed `RepairStateStore`: one JSON file per ticket, replaced
 * atomically. A damaged file is an error, so a lost record never turns into a
 * fresh fix budget.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "../core/bounded-sandbox.ts";
import { parseRepairState, type RepairState, type RepairStateStore } from "../core/repair-state.ts";

export const createFileRepairStateStore = (directory: string): RepairStateStore => {
  const pathFor = (repositoryId: string, ticketId: string): string =>
    join(directory, `${encodeURIComponent(repositoryId)}__${encodeURIComponent(ticketId)}.repair.json`);

  const load = (repositoryId: string, ticketId: string): RepairState | null => {
    const target = pathFor(repositoryId, ticketId);
    if (!existsSync(target)) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(target, "utf8"));
    } catch (error) {
      throw new Error(`Corrupt repair state file at ${target}: ${errorMessage(error)}`, { cause: error });
    }
    const parsed = parseRepairState(raw);
    if (!parsed.ok) throw new Error(`Invalid repair state at ${target}: ${parsed.reason}`);
    return parsed.state;
  };

  return {
    load: (repositoryId, ticketId) => new Promise((resolve) => { resolve(load(repositoryId, ticketId)); }),
    save: (state) => {
      mkdirSync(directory, { recursive: true });
      const target = pathFor(state.repositoryId, state.ticketId);
      const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(temporary, target);
      return Promise.resolve();
    },
  };
};
