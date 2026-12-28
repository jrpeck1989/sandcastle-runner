/**
 * A stand-in `docker` / `podman` executable plus a stand-in `claude` CLI.
 *
 * The fake runtime is a real program on PATH, so a test crosses the same process
 * boundary as production. `run` executes the container's script on the host, in
 * the directory the real runtime would have bind-mounted as the workspace, with
 * only the variables the real runtime would have passed in. Exit codes follow
 * the Docker CLI: 125 when a container cannot start, 1 for a missing image.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface RecordedContainer {
  readonly runtime: string;
  readonly image: string;
  readonly volumes: readonly string[];
  readonly envNames: readonly string[];
  readonly args: readonly string[];
  readonly script: string;
  /** Names of every credential-like variable the CLI process itself held. */
  readonly cliSecretNames: readonly string[];
}

export type AgentBehaviour = "complete" | "blocked" | "hang";
export type PullBehaviour = "ok" | "fail" | "hang";

export interface FakeRuntimeOptions {
  /** Runtimes that are installed but whose daemon or machine is not running. */
  readonly down?: readonly ("docker" | "podman")[];
  readonly images?: readonly string[];
  readonly behaviour?: AgentBehaviour;
  readonly pullBehaviour?: PullBehaviour;
  /** Lines the stand-in harness writes to stderr on every invocation. */
  readonly harnessStderr?: readonly string[];
}

export interface FakeContainerRuntime {
  /** PATH value that resolves the fake runtimes first and the real git and node after them. */
  readonly path: string;
  readonly containers: () => readonly RecordedContainer[];
  /** Names of images pulled via `<runtime> pull`. */
  readonly pulls: () => readonly string[];
  /** Names of the containers the runner force-removed. */
  readonly removed: () => readonly string[];
  readonly setBehaviour: (behaviour: AgentBehaviour) => void;
}

const RUNTIME = String.raw`
const { appendFileSync, readFileSync, writeFileSync, mkdtempSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { basename, join, dirname } = require("node:path");
const root = dirname(dirname(process.argv[1]));
const runtime = basename(process.argv[1]);
const args = process.argv.slice(2);
const statePath = join(root, "state.json");
const state = JSON.parse(readFileSync(statePath, "utf8"));
if (args[0] === "info") {
  if (!state.down.includes(runtime)) process.exit(0);
  console.error("Cannot connect to the daemon. Is it running?");
  process.exit(1);
}
if (args[0] === "image" && args[1] === "inspect") process.exit(state.images.includes(args[2]) ? 0 : 1);
if (args[0] === "pull") {
  const image = args[1] || "";
  appendFileSync(join(root, "pulls.log"), image + "\n");
  if (state.pullBehaviour === "hang") {
    setTimeout(() => {}, 60000);
    return;
  }
  if (state.pullBehaviour === "fail") {
    console.error("Error response from daemon: pull access denied for " + image);
    process.exit(1);
  }
  console.log("Pulling " + image);
  if (!state.images.includes(image)) {
    state.images.push(image);
    writeFileSync(statePath, JSON.stringify(state));
  }
  console.log("Status: Downloaded newer image for " + image);
  process.exit(0);
}
if (args[0] === "rm") { appendFileSync(join(root, "removed.log"), args[args.length - 1] + "\n"); process.exit(0); }
if (args[0] === "container") process.exit(1);
if (args[0] !== "run") process.exit(125);

const VALUE_FLAGS = new Set(["--name", "--cap-drop", "--security-opt", "--memory", "--cpus", "--pids-limit", "--network", "--user", "-v", "-w", "-e", "--entrypoint"]);
const flags = [];
let index = 1;
for (; index < args.length && args[index].startsWith("-"); index += 1) {
  if (VALUE_FLAGS.has(args[index])) { flags.push([args[index], args[index + 1]]); index += 1; }
  else flags.push([args[index], ""]);
}
const all = (name) => flags.filter(([flag]) => flag === name).map(([, value]) => value);
const image = args[index];
const command = args.slice(index + 1);
// The published images start with "sleep infinity"; without --entrypoint a command would be lost.
if (all("--entrypoint")[0] !== "sh" || command[0] !== "-c") {
  console.error("sleep: invalid option -- 'c'");
  process.exit(1);
}
const workdir = all("-w")[0];
const workspace = all("-v").map((volume) => volume.split(":")).find(([, target]) => target === workdir);
const home = mkdtempSync(join(root, "home-"));
const env = { PATH: join(root, "harness") + ":" + process.env.PATH, HOME: home };
for (const entry of all("-e")) {
  const cut = entry.indexOf("=");
  if (cut < 0) { if (process.env[entry] !== undefined) env[entry] = process.env[entry]; }
  else env[entry.slice(0, cut)] = entry.slice(cut + 1);
}
appendFileSync(join(root, "containers.jsonl"), JSON.stringify({
  runtime, image, volumes: all("-v"), envNames: all("-e").map((entry) => entry.split("=")[0]), args, script: command[1],
  cliSecretNames: Object.keys(process.env).filter((name) => /TOKEN|KEY|SECRET/.test(name)).sort(),
}) + "\n");
const ran = spawnSync("sh", ["-c", command[1]], { cwd: workspace[0], env, stdio: "inherit" });
process.exit(ran.status ?? 137);
`;

const CLAUDE = String.raw`
const { readFileSync, mkdirSync, writeFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { join, dirname } = require("node:path");
const root = dirname(dirname(process.argv[1]));
const { behaviour, harnessStderr } = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
const args = process.argv.slice(2);
const model = args[args.indexOf("--model") + 1];
const prompt = readFileSync(0, "utf8");
const say = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const finish = (result) => {
  say({ type: "assistant", message: { model, content: [{ type: "text", text: result }] } });
  say({
    type: "result", subtype: "success", is_error: false, result, total_cost_usd: 0.25,
    modelUsage: { [model]: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 5, cacheCreationInputTokens: 0, costUSD: 0.25 } },
  });
};
say({ type: "system", subtype: "init", model });
for (const line of harnessStderr) process.stderr.write(line + "\n");
if (prompt.includes("SANDCASTLE-PREFLIGHT-OK")) finish("SANDCASTLE-PREFLIGHT-OK");
else if (prompt.includes("Role: pr-writer")) finish(JSON.stringify({
  title: "Add a greeting command (#7)",
  body: [
    "## Why", "", "No greeting command existed yet. Ref: #7.",
    "", "## What shipped", "", "- Users can run the greeting script to print hello.",
    "", "## Checks", "", "- Not checked: manual verification steps.",
    "", "## Test it yourself", "", "About 1 minute. Start with git fetch origin && git checkout factory/issue-7.", "", "### Command line", "", "1. sh greeting.sh (Not run by the author)", "   Expect: prints hello.",
    "", "## Decisions needed", "", "None. This can merge once reviewed.",
    "", "## Risk", "", "**Door:** two-way. **Blast radius:** new greeting script only.",
  ].join("\n"),
}));
else if (args.includes("plan")) finish(JSON.stringify({ verdict: "approve", summary: "Criteria met.", findings: [], priorFindings: [] }));
else if (behaviour === "hang") setTimeout(() => {}, 8000);
else if (behaviour === "blocked") finish("I cannot go on.\n<factory-blocked>The ticket does not say which greeting to print.</factory-blocked>");
else {
  mkdirSync("tests", { recursive: true });
  writeFileSync("greeting.sh", "#!/bin/sh\necho hello\n");
  writeFileSync("tests/greeting.sh", '#!/bin/sh\ntest "$(sh greeting.sh)" = "hello"\n');
  execFileSync("git", ["add", "--all"]);
  execFileSync("git", ["commit", "--quiet", "-m", "Add greeting.sh"]);
  finish("Every criterion is met.\n<promise>COMPLETE</promise>");
}
`;

const writeProgram = (file: string, source: string): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!${process.execPath}\n${source}`);
  chmodSync(file, 0o755);
};

export const createFakeContainerRuntime = (root: string, options: FakeRuntimeOptions = {}): FakeContainerRuntime => {
  const stateFile = join(root, "state.json");
  const images = options.images ?? ["sandbox:test"];
  const setBehaviour = (behaviour: AgentBehaviour): void => {
    mkdirSync(root, { recursive: true });
    writeFileSync(
      stateFile,
      JSON.stringify({
        images: [...images],
        behaviour,
        down: options.down ?? [],
        pullBehaviour: options.pullBehaviour ?? "ok",
        harnessStderr: options.harnessStderr ?? [],
      }),
    );
  };
  setBehaviour(options.behaviour ?? "complete");
  for (const runtime of ["docker", "podman"]) writeProgram(join(root, "bin", runtime), RUNTIME);
  writeProgram(join(root, "harness", "claude"), CLAUDE);
  // macOS has no `timeout`; every sandbox image does.
  const timeout = join(root, "harness", "timeout");
  writeFileSync(timeout, '#!/bin/sh\nshift\nexec "$@"\n');
  chmodSync(timeout, 0o755);

  return {
    path: `${join(root, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`,
    containers: () => {
      const log = join(root, "containers.jsonl");
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as RecordedContainer);
    },
    pulls: () => {
      const log = join(root, "pulls.log");
      return existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").filter(Boolean) : [];
    },
    removed: () => {
      const log = join(root, "removed.log");
      return existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [];
    },
    setBehaviour,
  };
};
