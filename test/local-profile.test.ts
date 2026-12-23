/**
 * End-to-end tests for `run --profile local`: the real CLI command and delivery
 * engine, real temporary git repositories, fake `docker` / `podman` programs on
 * PATH, and a stubbed GitHub API.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createTempProject, type TempProject } from "../src/adapters/temp-project.ts";
import { runDeliveryCommand, type RunCliOptions } from "../src/cli/run.ts";
import { gitHubSlugFromRemoteUrl } from "../src/core/local-profile.ts";
import {
  createFakeContainerRuntime,
  type FakeContainerRuntime,
  type FakeRuntimeOptions,
} from "./helpers/fake-container-runtime.ts";
import { createFakeLinearServer } from "./helpers/fake-linear.ts";

const REPO = "example-org/example-repo";
const CLAUDE_KEY = "dummy-claude-key-for-local-runs";
const GITHUB_TOKEN = "dummy-personal-token-for-local-runs";

const ticketText = (labels: readonly string[]): string =>
  `---\nid: 7\ntitle: Add a greeting script\nstate: open\nlabels: [${labels.join(", ")}]\n---\n\nAdd \`greeting.sh\`. It prints \`hello\`.\n`;

interface GitHubCall {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

/** Answers the pull request endpoints the publisher documents, with branch tips read from the real temp remote. */
const fakeGitHubApi = (project: TempProject) => {
  const calls: GitHubCall[] = [];
  const pulls: Record<string, unknown>[] = [];
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchFn = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = init?.method ?? "GET";
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const path = url.pathname.replace(`/repos/${REPO}`, "");
    calls.push({ method, path, authorization: new Headers(init?.headers).get("authorization"), body });
    if (method === "GET" && path === "/pulls") return json(200, pulls);
    if (method === "POST" && path === "/pulls") {
      const { title, body: text, head, base } = body as Record<"title" | "body" | "head" | "base", string>;
      const pull = {
        number: 41,
        html_url: `https://github.com/${REPO}/pull/41`,
        state: "open",
        draft: false,
        title,
        body: text,
        head: { ref: head, sha: await project.remoteTip(head), repo: { full_name: REPO } },
        base: { ref: base, sha: await project.remoteTip(base) },
      };
      pulls.push(pull);
      return json(201, pull);
    }
    const branch = /^\/branches\/(.+)$/.exec(path)?.[1];
    if (method === "GET" && branch !== undefined) {
      const name = decodeURIComponent(branch);
      return json(200, { name, commit: { sha: await project.remoteTip(name) } });
    }
    if (method === "GET" && path.startsWith("/compare/")) return json(200, { status: "ahead" });
    return json(404, { message: "Not Found" });
  }) as typeof fetch;
  return { calls, fetchFn };
};

interface World {
  readonly project: TempProject;
  readonly runtime: FakeContainerRuntime;
  readonly github: ReturnType<typeof fakeGitHubApi>;
  readonly stateDir: string;
  readonly ticketFile: string;
  readonly env: Record<string, string>;
  readonly run: (args?: readonly string[], env?: Readonly<Record<string, string | undefined>>, options?: RunCliOptions) => ReturnType<typeof runDeliveryCommand>;
}

// Every test has its own repositories, runtime, and state, so they can share the clock.
describe.concurrent("run --profile local", () => {
  const cleanups: (() => void)[] = [];
  afterAll(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  const makeWorld = async (
    config: Readonly<Record<string, unknown>> = {},
    runtimeOptions: FakeRuntimeOptions = {},
  ): Promise<World> => {
    const project = await createTempProject();
    cleanups.push(project.cleanup);
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "sandcastle-local-profile-")));
    cleanups.push(() => {
      rmSync(scratch, { recursive: true, force: true });
    });
    const runtime = createFakeContainerRuntime(join(scratch, "runtime"), runtimeOptions);
    const github = fakeGitHubApi(project);
    const ticketFile = join(project.repoDir, "tickets", "7.md");
    mkdirSync(join(project.repoDir, "tickets"));
    writeFileSync(ticketFile, ticketText(["ready-for-agent", "factory:run"]));
    writeFileSync(
      join(project.repoDir, "sandcastle-runner.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        tracker: { type: "local-markdown", directory: "tickets" },
        checks: { command: "sh check.sh", timeoutMs: 20_000 },
        ...config,
        container: { image: "sandbox:test", egress: { profile: "unrestricted" }, ...(config.container ?? {}) },
      }),
    );
    const stateDir = join(scratch, "state");
    const env = {
      PATH: runtime.path,
      HOME: scratch,
      SANDCASTLE_CLAUDE_API_KEY: CLAUDE_KEY,
      GITHUB_TOKEN,
    };
    return {
      project,
      runtime,
      github,
      stateDir,
      ticketFile,
      env,
      run: (args = [], overrides = {}, options = {}) =>
        runDeliveryCommand(
          ["--profile", "local", "--ticket", "7", "--repo", REPO, "--state-dir", stateDir, "--json", ...args],
          { cwd: project.repoDir, env: { ...env, ...overrides }, fetchFn: github.fetchFn, ...options },
        ),
    };
  };

  it.each(["docker", "podman"] as const)(
    "takes a ticket to a pull request with %s, local credentials, and no GitHub App",
    async (runtimeName) => {
      const world = await makeWorld();
      const result = await world.run(["--runtime", runtimeName]);

      expect(result.stderr).not.toContain("refused");
      const parsed = JSON.parse(result.stdout) as Record<string, unknown> & {
        branch: string;
        pull: { number: number; headSha: string };
      };
      expect(parsed).toMatchObject({
        outcome: "published",
        ticketId: "7",
        publishAction: "created",
        pull: { number: 41 },
        checkReport: { status: "skipped" },
        next: "human-review",
      });
      expect(result.exitCode).toBe(0);

      // The agent's commit reached the real remote, and the ticket now waits for a person.
      expect(await world.project.remoteTip(parsed.branch)).toBe(parsed.pull.headSha);
      expect(readFileSync(world.ticketFile, "utf8")).toContain("awaiting-human");

      // Four probes (implement, review, fix, pr-writer), one implementation, one check, one review, one pr-writer: all in the chosen runtime and image.
      const containers = world.runtime.containers();
      expect(new Set(containers.map(({ runtime }) => runtime))).toEqual(new Set([runtimeName]));
      expect(new Set(containers.map(({ image }) => image))).toEqual(new Set(["sandbox:test"]));
      expect(containers).toHaveLength(8);

      // A container never gets a GitHub credential, nor does the container CLI.
      for (const { envNames, cliSecretNames } of containers) {
        expect([...envNames, ...cliSecretNames].filter((name) => /^(GH|GITHUB)_/.test(name))).toEqual([]);
      }
      // A personal token opens the PR. It must never pose as the independent check.
      expect(world.github.calls.filter(({ path }) => path.includes("check-runs"))).toEqual([]);
      expect(new Set(world.github.calls.map(({ authorization }) => authorization))).toEqual(new Set([`Bearer ${GITHUB_TOKEN}`]));
    },
    60_000,
  );

  it("mounts configured host paths read-only, resolving ~, relative paths, and symlinks", async () => {
    const world = await makeWorld({
      container: { mounts: [{ source: "~/cache", target: "/opt/cache" }] },
      roles: { review: { container: { mounts: [{ source: "shared/link", target: "/opt/rules" }] } } },
    });
    const home = world.env.HOME ?? "";
    mkdirSync(join(home, "cache"));
    mkdirSync(join(home, "real-rules"));
    mkdirSync(join(world.project.repoDir, "shared"));
    symlinkSync(join(home, "real-rules"), join(world.project.repoDir, "shared", "link"));

    expect((await world.run()).exitCode).toBe(0);
    const extraMounts = world.runtime
      .containers()
      .map(({ volumes }) => volumes.filter((volume) => volume.includes(":/opt/")));
    // Probes run implement, review, fix, pr-writer; then the work, the check (which gets no host mounts), the review, and the pr-writer.
    const cache = [`${home}/cache:/opt/cache:ro`];
    const rules = [`${home}/real-rules:/opt/rules:ro`];
    expect(extraMounts.filter(({ length }) => length > 0).sort()).toEqual([cache, cache, cache, cache, cache, rules, rules]);
    expect(extraMounts).toHaveLength(8);
  }, 60_000);

  const ledgerCommands = (file: string) => ({ enabled: true, beginCommand: `cat >> '${file}'; echo >> '${file}'`, endCommand: `cat >> '${file}'; echo >> '${file}'` });
  const readLedger = (file: string) =>
    readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

  it("alerts and closes the ledger on a published run, and a dead webhook changes nothing", async () => {
    const ledgerFile = join(realpathSync(tmpdir()), `sandcastle-ledger-${String(process.pid)}-published.jsonl`);
    cleanups.push(() => {
      rmSync(ledgerFile, { force: true });
    });
    const world = await makeWorld({
      notifier: { targets: [{ type: "webhook", url: "https://alerts.example.com/hook" }, { type: "local", file: "alerts.log" }] },
      bookend: ledgerCommands(ledgerFile),
    });
    const lines: string[] = [];
    const result = await world.run([], {}, { onProgress: (line) => lines.push(line) });

    expect(result.exitCode).toBe(0);
    const alerts = readFileSync(join(world.project.repoDir, "alerts.log"), "utf8");
    expect(alerts).toContain(`https://github.com/${REPO}/pull/41`);
    // The stub answers 404 to anything but the GitHub endpoints.
    expect(lines.filter((line) => line.startsWith("Warning: the webhook alert was not delivered"))).toHaveLength(1);

    const [begin, end, ...rest] = readLedger(ledgerFile);
    expect(rest).toEqual([]);
    expect(begin).toMatchObject({ phase: "begin", mode: "live", repositoryId: REPO, ticketId: "7" });
    expect(end).toMatchObject({
      phase: "end",
      runId: begin?.runId,
      outcome: "published",
      artifacts: { pullRequest: { number: 41, action: "created" } },
      // Seven model calls (4 probes + implement + review + pr-writer) at 100 in, 20 out, 5 cached, and $0.25 each.
      usage: {
        totals: { invocations: 7, totalTokens: 875, reportedCostUsd: 1.75, costComplete: true },
        byHarness: [{ harness: "claude-code", invocations: 7 }],
      },
    });
  }, 60_000);

  it("hands a blocked ticket back with an alert, a ledger end, and no pull request", async () => {
    const ledgerFile = join(realpathSync(tmpdir()), `sandcastle-ledger-${String(process.pid)}-blocked.jsonl`);
    cleanups.push(() => {
      rmSync(ledgerFile, { force: true });
    });
    const world = await makeWorld(
      { notifier: { targets: [{ type: "local", file: "alerts.log" }] }, bookend: ledgerCommands(ledgerFile) },
      { behaviour: "blocked" },
    );
    const result = await world.run();

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ outcome: "blocked", handover: { labelled: true, commented: true } });
    const alerts = readFileSync(join(world.project.repoDir, "alerts.log"), "utf8");
    expect(alerts).toContain("The ticket does not say which greeting to print.");
    expect(readLedger(ledgerFile).map(({ phase, outcome }) => [phase, outcome])).toEqual([["begin", undefined], ["end", "blocked"]]);
    expect(world.github.calls.filter(({ method }) => method !== "GET")).toEqual([]);
  }, 60_000);

  it("stops at the approval without a GitHub token, then publishes the same commit once there is one", async () => {
    const world = await makeWorld();
    const first = await world.run([], { GITHUB_TOKEN: undefined });
    expect(first.exitCode).toBe(0);
    const approved = JSON.parse(first.stdout) as { outcome: string; head: string };
    expect(approved.outcome).toBe("approved");
    expect(world.github.calls).toEqual([]);
    // Nobody is working on it now, so it must not hold up the queue.
    expect(readFileSync(world.ticketFile, "utf8")).not.toContain("factory:reviewing");

    const second = await world.run();
    expect(JSON.parse(second.stdout)).toMatchObject({ outcome: "published", head: approved.head, pull: { number: 41 } });
    // The second run never asks for the work to be done again.
    const implementations = world.runtime.containers().filter(({ args }) => args.join(" ").includes("--max-turns") && !args.join(" ").includes("--tools") && !args.join(" ").includes("plan"));
    expect(implementations).toHaveLength(1);
  }, 60_000);

  const claimAsIfKilled = (world: World) => {
    writeFileSync(world.ticketFile, ticketText(["ready-for-agent", "factory:run", "factory:reviewing"]));
  };

  it("takes up its own ticket again after a run was killed", async () => {
    const world = await makeWorld();
    const first = await world.run([], { GITHUB_TOKEN: undefined });
    const { head } = JSON.parse(first.stdout) as { head: string };
    claimAsIfKilled(world);
    expect(JSON.parse((await world.run()).stdout)).toMatchObject({ outcome: "published", head });
  }, 60_000);

  it("leaves a ticket alone that another runner has claimed", async () => {
    const world = await makeWorld();
    claimAsIfKilled(world);
    expect(JSON.parse((await world.run()).stdout)).toMatchObject({ outcome: "refused", stage: "eligibility" });
    expect(readFileSync(world.ticketFile, "utf8")).toContain("factory:reviewing");
    expect(world.runtime.containers()).toEqual([]);
  }, 60_000);

  it("turns an interrupt into a blocked ticket, a removed container, and a closed ledger", async () => {
    const ledgerFile = join(realpathSync(tmpdir()), `sandcastle-ledger-${String(process.pid)}-interrupt.jsonl`);
    cleanups.push(() => {
      rmSync(ledgerFile, { force: true });
    });
    const world = await makeWorld({ bookend: ledgerCommands(ledgerFile) }, { behaviour: "hang" });
    const controller = new AbortController();
    const result = await world.run([], {}, {
      interrupt: controller.signal,
      onProgress: (line) => {
        if (line.startsWith("Running implement")) setTimeout(() => { controller.abort(); }, 500);
      },
    });

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ outcome: "blocked" });
    expect(result.stdout).toContain("interrupted");
    const agent = world.runtime.containers().at(-1)?.args ?? [];
    expect(world.runtime.removed()).toContain(agent[agent.indexOf("--name") + 1]);
    expect(readFileSync(world.ticketFile, "utf8")).toContain("blocked");
    expect(readLedger(ledgerFile).map(({ phase }) => phase)).toEqual(["begin", "end"]);
    expect(readdirSync(join(world.stateDir, "locks"))).toEqual([]);
  }, 60_000);

  it("handles a real Ctrl-C in the real command", async () => {
    const world = await makeWorld({}, { behaviour: "hang" });
    const cli = join(import.meta.dirname, "..", "src", "cli", "index.ts");
    const child = spawn(
      process.execPath,
      [cli, "run", "--profile", "local", "--ticket", "7", "--state-dir", world.stateDir, "--json"],
      { cwd: world.project.repoDir, env: { ...world.env, GITHUB_TOKEN: "" }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => {
      const before = stderr;
      stderr += chunk.toString("utf8");
      if (!before.includes("Running implement") && stderr.includes("Running implement")) {
        setTimeout(() => child.kill("SIGINT"), 500);
      }
    });
    const exitCode = await new Promise((resolve) => child.on("close", resolve));
    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({ outcome: "blocked" });
    expect(readFileSync(world.ticketFile, "utf8")).toContain("factory:blocked");
    expect(readdirSync(join(world.stateDir, "locks"))).toEqual([]);
  }, 60_000);

  it.each([
    ["the image is not on this machine", {}, { images: [] }, {}, /Image "sandbox:test" is not on this machine/],
    ["the runtime is not running", {}, { down: ["docker"] }, {}, /docker is not available: Cannot connect/],
    ["there is no check command", { checks: {} }, {}, {}, /Missing checks\.command/],
    ["a mount source is missing", { container: { mounts: [{ source: "~/nope", target: "/opt/nope" }] } }, {}, {}, /Mount source "~\/nope" does not exist/],
    ["the tracker has no credential", { tracker: { type: "github-issues" } }, {}, { GITHUB_TOKEN: undefined }, /Set GITHUB_TOKEN or GH_TOKEN/],
  ] as const)("refuses before any model call when %s", async (_name, config, runtimeOptions, env, message) => {
    const world = await makeWorld(config, runtimeOptions);
    const before = readFileSync(world.ticketFile, "utf8");
    const result = await world.run([], env);
    expect(result.exitCode).toBe(1);
    const refusal = JSON.parse(result.stdout) as { outcome: string; stage: string; reasons: string[] };
    expect(refusal).toMatchObject({ outcome: "refused", stage: "startup" });
    expect(refusal.reasons.join("\n")).toMatch(message);
    expect(world.runtime.containers()).toEqual([]);
    expect(readFileSync(world.ticketFile, "utf8")).toBe(before);
  }, 30_000);

  it("refuses a second run of a ticket that is still running, and takes over a dead run's lock", async () => {
    const world = await makeWorld();
    const lock = join(world.stateDir, "locks", "7.lock");
    mkdirSync(join(world.stateDir, "locks"), { recursive: true });
    writeFileSync(lock, String(process.pid));
    const refused = await world.run();
    expect(refused.stdout).toContain("is already running ticket 7");
    expect(world.runtime.containers()).toEqual([]);

    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lock, String(gone));
    expect((await world.run()).exitCode).toBe(0);
    expect(existsSync(lock)).toBe(false);
  }, 60_000);

  it("says when the configured network limit is not enforced on this machine", async () => {
    const world = await makeWorld({ container: { egress: { profile: "provider-only" } } }, { behaviour: "blocked" });
    const lines: string[] = [];
    await world.run([], {}, { onProgress: (line) => lines.push(line) });
    expect(lines.join("\n")).toContain('the "provider-only" network limit for implement is not enforced locally');
  }, 60_000);

  it("idempotently attaches the published Runner PR URL to Linear on awaiting-human with zero comments", async () => {
    const LINEAR_API_KEY = "dummy-linear-local-key";
    const world = await makeWorld({
      tracker: { type: "linear", teamKey: "ENG" },
    });
    const linear = createFakeLinearServer(
      [
        {
          id: "ENG-7",
          uuid: "uuid-local-eng-7",
          title: "Add a greeting script",
          description: "Add `greeting.sh`. It prints `hello`.",
          labels: ["ready-for-agent", "factory:run"],
        },
      ],
      { apiKey: LINEAR_API_KEY, teamKey: "ENG" },
    );
    const routedFetch: typeof fetch = (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      return url.includes("api.linear.app") ? linear.fetchFn(input, init) : world.github.fetchFn(input, init);
    };

    const first = await runDeliveryCommand(
      ["--profile", "local", "--ticket", "ENG-7", "--repo", REPO, "--state-dir", world.stateDir, "--json"],
      { cwd: world.project.repoDir, env: { ...world.env, LINEAR_API_KEY }, fetchFn: routedFetch },
    );
    expect(first.exitCode, first.stdout + first.stderr).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({
      outcome: "published",
      ticketId: "ENG-7",
      stageUpdated: true,
      pull: { number: 41, url: `https://github.com/${REPO}/pull/41` },
      next: "human-review",
    });

    expect(linear.issuesById.get("ENG-7")?.labels.map((l) => l.name)).toContain("factory:awaiting-human");
    expect(linear.issuesById.get("ENG-7")?.attachments).toHaveLength(1);
    expect(linear.issuesById.get("ENG-7")?.attachments[0]?.url).toBe(`https://github.com/${REPO}/pull/41`);
    expect(linear.issuesById.get("ENG-7")?.comments).toEqual([]);
    const firstAttachmentId = linear.issuesById.get("ENG-7")?.attachments[0]?.id;
    const createCall = linear.mutations.find((m) => m.operation === "CreateAttachment");
    expect(createCall?.variables.issueId).toBe("uuid-local-eng-7");

    // Re-running from the published checkpoint re-links idempotently with zero duplicate attachments or comments.
    const second = await runDeliveryCommand(
      ["--profile", "local", "--ticket", "ENG-7", "--repo", REPO, "--state-dir", world.stateDir, "--json"],
      { cwd: world.project.repoDir, env: { ...world.env, LINEAR_API_KEY }, fetchFn: routedFetch },
    );
    expect(second.exitCode, second.stdout + second.stderr).toBe(0);
    expect(linear.issuesById.get("ENG-7")?.attachments).toHaveLength(1);
    expect(linear.issuesById.get("ENG-7")?.attachments[0]?.id).toBe(firstAttachmentId);
    expect(linear.issuesById.get("ENG-7")?.comments).toEqual([]);
  }, 60_000);

  it("emits a warning and preserves awaiting-human when Linear PR attachment fails transiently in a local run", async () => {
    const LINEAR_API_KEY = "dummy-linear-local-warn-key";
    const world = await makeWorld({
      tracker: { type: "linear", teamKey: "ENG" },
    });
    const linear = createFakeLinearServer(
      [
        {
          id: "ENG-7",
          uuid: "uuid-local-warn-eng-7",
          title: "Add a greeting script",
          description: "Add `greeting.sh`. It prints `hello`.",
          labels: ["ready-for-agent", "factory:run"],
        },
      ],
      { apiKey: LINEAR_API_KEY, teamKey: "ENG", failAttachmentFor: ["ENG-7"] },
    );
    const routedFetch: typeof fetch = (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      return url.includes("api.linear.app") ? linear.fetchFn(input, init) : world.github.fetchFn(input, init);
    };

    const progressLines: string[] = [];
    const result = await runDeliveryCommand(
      ["--profile", "local", "--ticket", "ENG-7", "--repo", REPO, "--state-dir", world.stateDir, "--json"],
      {
        cwd: world.project.repoDir,
        env: { ...world.env, LINEAR_API_KEY },
        fetchFn: routedFetch,
        onProgress: (line) => progressLines.push(line),
      },
    );

    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      outcome: "published",
      ticketId: "ENG-7",
      stageUpdated: true,
      next: "human-review",
    });
    expect(String(parsed.pullLinkWarning)).toMatch(/attachmentCreate failed/i);
    expect(progressLines.some((line) => /Warning:.*attach pull request.*attachmentCreate failed/i.test(line))).toBe(true);
    expect(linear.issuesById.get("ENG-7")?.labels.map((l) => l.name)).toContain("factory:awaiting-human");
    expect(linear.issuesById.get("ENG-7")?.labels.map((l) => l.name)).not.toContain("factory:blocked");
    expect(linear.issuesById.get("ENG-7")?.attachments).toEqual([]);
    expect(linear.issuesById.get("ENG-7")?.comments).toEqual([]);
  }, 60_000);

  it.each([
    [["--profile", "local", "--mode", "simulated"], /cannot be combined with --mode simulated/],
    [["--profile", "ci"], /Invalid --profile "ci"/],
    [["--profile", "local", "--runtime", "lxc"], /Invalid --runtime "lxc"/],
    [["--runtime", "docker"], /only apply to --profile local/],
  ])("rejects the flags %j", async (args, message) => {
    const result = await runDeliveryCommand(args, { env: {} });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(message);
  });
});

describe("gitHubSlugFromRemoteUrl", () => {
  it.each([
    ["git@github.com:example-org/example-repo.git", REPO],
    ["https://github.com/example-org/example-repo", REPO],
    ["ssh://git@github.com/example-org/example-repo.git", REPO],
    ["https://gitlab.com/example-org/example-repo.git", undefined],
    ["https://github.com.example.com/example-org/example-repo.git", undefined],
    ["/srv/git/example-repo.git", undefined],
  ])("reads %s", (url, slug) => {
    expect(gitHubSlugFromRemoteUrl(url)).toBe(slug);
  });
});
