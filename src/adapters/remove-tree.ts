/**
 * Removes a directory an untrusted process wrote to, without throwing.
 *
 * When a first removal attempt fails (e.g. read-only subdirectories), owner
 * permissions (`0o700`) are restored recursively without following symlinks
 * and removal is retried once.
 */
import { chmodSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const OWNER_ALL = 0o700;

const restoreOwnerAccess = (path: string): void => {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory()) return;
    chmodSync(path, stat.mode | OWNER_ALL);
    for (const name of readdirSync(path)) restoreOwnerAccess(join(path, name));
  } catch {
    // The removal retry reports whatever still blocks deletion.
  }
};

const remove = (path: string): void => {
  rmSync(path, { recursive: true, force: true });
};

/** Removes `path` and everything inside it. Returns `null` on success or an error message on failure. */
export const removeTree = (path: string): string | null => {
  try {
    remove(path);
    return null;
  } catch {
    restoreOwnerAccess(path);
  }
  try {
    remove(path);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};
