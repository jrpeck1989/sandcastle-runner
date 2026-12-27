import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ISOLATED_GIT_ENV } from "../src/adapters/temp-project.ts";
import { isIgnoredInDirectory } from "../src/core/gitignore.ts";

/** Root `.gitignore`, `.sandcastle/.gitignore`, and whether `.sandcastle/.env` is ignored. */
const CASES: readonly (readonly [string | undefined, string | undefined, boolean])[] = [
  [undefined, undefined, false],
  // Nested patterns.
  [undefined, ".env", true],
  [undefined, "/.env", true],
  [undefined, "*", true],
  [undefined, ".env*", true],
  [undefined, "**", true],
  [undefined, "**/.env", true],
  [undefined, ".e?v", true],
  [undefined, ".en[a-w]", true],
  [undefined, ".en[!v]", false],
  [undefined, "\\.env", true],
  [undefined, ".env\r\n", true],
  [undefined, ".env  ", true],
  [undefined, " .env", false],
  [undefined, ".env\\ ", false],
  [undefined, ".env/", false],
  [undefined, ".env.local\nlogs/", false],
  [undefined, "xenv", false],
  [undefined, "sub/.env", false],
  [undefined, ".sandcastle/.env", false],
  [undefined, ".en[v", false],
  [undefined, ".en[z-a]", false],
  // Comments.
  [undefined, "# .env", false],
  [undefined, ".env # local overrides", false],
  [undefined, "\\#.env", false],
  // The last matching rule wins.
  [undefined, "!.env", false],
  [undefined, ".env\n!.env", false],
  [undefined, "*\n!.env", false],
  [undefined, "!.env\n.env", true],
  [undefined, "*\n!.gitignore", true],
  [undefined, "\\!.env", false],
  // Root patterns.
  [".sandcastle/.env", undefined, true],
  ["/.sandcastle/.env", undefined, true],
  [".sandcastle/*", undefined, true],
  [".sandcastle/**", undefined, true],
  [".sandcastle/", undefined, true],
  [".sandcastle", undefined, true],
  [".env", undefined, true],
  ["**/.env", undefined, true],
  ["*/.env", undefined, true],
  ["/.env", undefined, false],
  ["/*.env", undefined, false],
  ["node_modules/", undefined, false],
  [".sandcastle/.env\n!.sandcastle/.env", undefined, false],
  // The nested file overrides the root one, except inside an ignored directory.
  [".sandcastle/.env", "!.env", false],
  ["!.sandcastle/.env", ".env", true],
  [".env", "logs/", true],
  [".sandcastle/", "!.env", true],
  [".sandcastle/\n!.sandcastle/", "!.env", false],
];

describe("isIgnoredInDirectory", () => {
  let repo = "";
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "sandcastle-gitignore-"));
    mkdirSync(join(repo, ".sandcastle"));
    writeFileSync(join(repo, ".sandcastle", ".env"), "");
    expect(spawnSync("git", ["init", "--quiet", repo], { env: { ...process.env, ...ISOLATED_GIT_ENV } }).status).toBe(0);
  });
  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it.each(CASES)("agrees with git for .gitignore %j and .sandcastle/.gitignore %j: %s", (root, nested, ignored) => {
    writeFileSync(join(repo, ".gitignore"), root ?? "");
    writeFileSync(join(repo, ".sandcastle", ".gitignore"), nested ?? "");
    const git = spawnSync("git", ["check-ignore", "--quiet", ".sandcastle/.env"], {
      cwd: repo,
      env: { ...process.env, ...ISOLATED_GIT_ENV },
    });
    expect(git.status).toBe(ignored ? 0 : 1);
    expect(isIgnoredInDirectory(".sandcastle", ".env", root, nested)).toBe(ignored);
  });
});
