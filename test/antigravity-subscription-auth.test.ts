import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { antigravityAdapter } from "../src/adapters/antigravity.ts";
import { withSubscriptionAuth } from "../src/adapters/antigravity-subscription-auth.ts";
import { shellQuote } from "../src/adapters/shell-quote.ts";
import { readAntigravityRun } from "../src/core/antigravity-stream.ts";
import { classifyHarnessErrorText } from "../src/core/harness-runner.ts";
import { antigravitySignIn, base64 } from "./helpers/antigravity-sign-in.ts";

const ENV_VAR = "ANTIGRAVITY_OAUTH_TOKEN";

describe("withSubscriptionAuth", () => {
  let home: string;
  let tokenFile: string;
  let sessionFile: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "agy-auth-"));
    tokenFile = join(home, ".gemini/antigravity-cli/antigravity-oauth-token-unified");
    sessionFile = `${tokenFile}-session`;
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const run = (script: string, value: string, extraEnv: Record<string, string> = {}) =>
    spawnSync("/bin/sh", ["-c", script], {
      env: { HOME: home, PATH: process.env.PATH ?? "", [ENV_VAR]: value, ...extraEnv },
      encoding: "utf8",
    });

  // Node reads the modes because `stat` takes different options on Linux and macOS.
  const PRINT_MODES_AND_SIZES = `for (const file of process.argv.slice(1)) {
    const { mode, size } = require("node:fs").statSync(file);
    console.log((mode & 0o777).toString(8), size);
  }`;

  /** What `agy` would see, one line each: both files' modes and sizes, the variable, and the umask. */
  const INSPECT = [
    'agy_file="$HOME/.gemini/antigravity-cli/antigravity-oauth-token-unified"',
    `${shellQuote(process.execPath)} -e ${shellQuote(PRINT_MODES_AND_SIZES)} "$agy_file" "$agy_file-session"`,
    `echo "\${${ENV_VAR}-unset}"`,
    "umask",
    'cat "$agy_file"',
  ].join("\n");

  it.each([
    ["raw JSON", antigravitySignIn(2), antigravitySignIn(2)],
    ["base64", base64(antigravitySignIn()), antigravitySignIn()],
    ["line-wrapped base64", `${base64(antigravitySignIn()).replace(/(.{76})/g, "$1\n")}\n`, antigravitySignIn()],
  ])("stores %s in both private files while the command runs, and removes them after", (_form, value, stored) => {
    const { status, stdout, stderr } = run(`umask 022\n${withSubscriptionAuth(INSPECT, ENV_VAR)}`, value);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    const lines = stdout.split("\n");
    expect(lines.slice(0, 4)).toEqual([`600 ${Buffer.byteLength(stored)}`, "600 0", "unset", "0022"]);
    expect(lines.slice(4).join("\n")).toBe(stored);
    expect(existsSync(tokenFile)).toBe(false);
    expect(existsSync(sessionFile)).toBe(false);
  });

  it("replaces files the image already holds without keeping their permissions", () => {
    mkdirSync(join(home, ".gemini/antigravity-cli"), { recursive: true });
    writeFileSync(tokenFile, "stale", { mode: 0o644 });
    writeFileSync(sessionFile, "stale", { mode: 0o644 });
    expect(statSync(tokenFile).mode & 0o777).toBe(0o644);
    const { stdout } = run(withSubscriptionAuth(INSPECT, ENV_VAR), antigravitySignIn());
    expect(stdout.split("\n").slice(0, 2)).toEqual([`600 ${Buffer.byteLength(antigravitySignIn())}`, "600 0"]);
  });

  it("stops before the command with a readable access error when the files cannot be written", () => {
    writeFileSync(join(home, ".gemini"), "a file where the directory should be");
    const { status, stdout } = run(withSubscriptionAuth("echo started", ENV_VAR), antigravitySignIn());
    expect(status).toBe(1);
    expect(stdout).not.toContain("started");
    const { outcome } = readAntigravityRun(stdout.split("\n"));
    expect(outcome).toMatchObject({ kind: "error", message: expect.stringContaining("sign-in file") as string });
    if (outcome?.kind === "error") expect(classifyHarnessErrorText(outcome.message, outcome.code)).toBe("missing-access");
  });

  it("runs the adapter's full command: agy is signed in, the model is still reported, and agy's exit code is kept", () => {
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "agy"), `#!/bin/sh\n${INSPECT}\necho\nexit 7\n`, { mode: 0o755 });
    const prepared = antigravityAdapter.prepareCommand({
      harness: "antigravity",
      mode: "review",
      modelId: "gemini-4-neon",
      prompt: "Review it.",
      credentialMode: "subscription",
      env: { [ENV_VAR]: antigravitySignIn() },
      limits: { timeoutMs: 1_000, maxTurns: 1, maxBudgetUsd: 1 },
    });
    if (!prepared.ok) throw new Error(prepared.detail);
    const { status, stdout } = run(prepared.prepared.command, antigravitySignIn(), {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    });
    expect(status).toBe(7);
    expect(stdout.split("\n").slice(1, 3)).toEqual(["600 0", "unset"]);
    // No conversation store exists here, so the reader says so. That it ran at all is the point.
    expect(stdout).toContain('"event":"sandcastle.answering_model"');
    expect(existsSync(tokenFile)).toBe(false);
  });
});
