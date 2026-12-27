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
  // Character classes.
  [undefined, ".en[!]", false],
  [undefined, ".en[^]", false],
  [undefined, ".en[]", false],
  [undefined, ".en[]v]", true],
  [undefined, ".en[!]a]", true],
  [undefined, ".en[a\\-z]", false],
  [undefined, ".en[v\\]", false],
  [undefined, ".en[v\\]]", true],
  [undefined, ".en[a-\\z]", true],
  [undefined, ".en[a-\\u]", false],
  [undefined, ".en[\\a-z]", true],
  [undefined, ".en[v-]", true],
  [undefined, ".en[a-c-z]", false],
  [undefined, ".en[[:alpha:]]", true],
  [undefined, ".en[![:digit:]]", true],
  [undefined, ".en[[:nope:]v]", false],
  [undefined, ".en[[:v]", true],
  [".sandcastle[!a].env", undefined, false],
  // A trailing backslash escapes nothing, so the pattern is malformed.
  [undefined, ".env\\", false],
  // Consecutive and partial double stars.
  [undefined, "**/env", false],
  [undefined, "**/**/.env", true],
  ["**/**/.env", undefined, true],
  ["/**/**/.env", undefined, true],
  ["/**/**/**/.env", undefined, true],
  ["**/andcastle/.env", undefined, false],
  [".sandcastle/**/.env", undefined, true],
  [".sandcastle/**/**/.env", undefined, true],
  ["/.s**.env", undefined, false],
  // Trailing spaces after an escaped backslash are not escaped themselves.
  [undefined, "foo\\\\ ", false],
  [undefined, "*\n!.env\\\\ ", true],
  [undefined, "*\n!.en\\v ", false],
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

  it.each([
    ["foo\\\\ ", "foo\\", true],
    ["foo\\\\ ", "foo\\ ", false],
    ["foo\\ ", "foo ", true],
    ["foo\\ ", "foo", false],
    ["foo\\   ", "foo ", true],
    ["foo\\\\\\  ", "foo\\ ", true],
  ])("trims trailing spaces of %j like git: matches %j is %s", (pattern, file, ignored) => {
    writeFileSync(join(repo, ".gitignore"), "");
    writeFileSync(join(repo, ".sandcastle", ".gitignore"), pattern);
    const git = spawnSync("git", ["check-ignore", "--quiet", `.sandcastle/${file}`], {
      cwd: repo,
      env: { ...process.env, ...ISOLATED_GIT_ENV },
    });
    expect(git.status).toBe(ignored ? 0 : 1);
    expect(isIgnoredInDirectory(".sandcastle", file, undefined, pattern)).toBe(ignored);
  });

  it.each([
    ["unclosed brackets", "[".repeat(50_000)],
    ["unclosed classes", "[[:".repeat(50_000)],
    ["repeated class openers", `[${"[:".repeat(50_000)}]`],
    ["alternating wildcards", `${"*?".repeat(20)}x`],
    ["many alternating wildcards", `${"*?".repeat(50_000)}x`],
    ["many double stars", `${"**/".repeat(50_000)}x`],
    ["escaped space before many spaces", `\\ ${" ".repeat(50_000)}x`],
    ["trailing spaces", `x${" ".repeat(50_000)}`],
    ["trailing backslashes", `${"\\".repeat(50_000)} `],
  ])("handles %s without crashing or stalling, and still applies the next rule", (_, line) => {
    const started = performance.now();
    expect(isIgnoredInDirectory(".sandcastle", ".env", line, line)).toBe(false);
    expect(isIgnoredInDirectory(".sandcastle", ".env", line, `${line}\n.env`)).toBe(true);
    // Takes milliseconds; the limit only has to catch exponential and quadratic work on a busy machine.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("treats non-segment ** as a single-segment wildcard per gitignore(5)", () => {
    // Git < 2.48 had a prefix-stripping quirk where `!/.sand**` un-ignored `.sandcastle/.env`;
    // Git 2.56+ fixed it to match gitignore(5) so `!/.sand**` only un-ignores `.sandcastle` itself.
    expect(isIgnoredInDirectory(".sandcastle", ".env", "*\n!/.sand**", undefined)).toBe(true);
    expect(isIgnoredInDirectory(".sandcastle", ".env", "*\n!/.sand**\n!.sandcastle/.env", undefined)).toBe(false);
  });
});
