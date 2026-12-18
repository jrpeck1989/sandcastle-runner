import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNotifierFromConfig, type ConfiguredNotifierOptions } from "../src/adapters/notifiers.ts";
import { parseRunnerConfig, type NotifierTarget } from "../src/core/config-schema.ts";
import type { NotificationEvent } from "../src/core/engine-ports.ts";
import type { AlertFailure } from "../src/core/notifier.ts";

const SECRET = "dummy-host-secret-123456";

const published: NotificationEvent = {
  type: "pr-published",
  repositoryId: "example-org/example-repo",
  ticketId: "42",
  displayId: "#42",
  branch: "factory/issue-42",
  baseBranch: "main",
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  prNumber: 17,
  prUrl: "https://github.com/example-org/example-repo/pull/17",
  action: "created",
  runId: "run-42",
  timestamp: "2026-12-18T08:15:00.000Z",
};

const blocked: NotificationEvent = {
  type: "blocked",
  repositoryId: "example-org/example-repo",
  ticketId: "42",
  displayId: "#42",
  branch: "factory/issue-42",
  headSha: null,
  reasons: [{ code: "checks-failed", detail: `printed ${SECRET}; $(touch pwned) "quoted"` }],
  runId: "run-42",
  timestamp: "2026-12-18T08:15:00.000Z",
};

interface SentRequest {
  readonly url: string;
  readonly init: RequestInit;
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sandcastle-notifiers-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const setup = (targets: readonly NotifierTarget[], options: Partial<ConfiguredNotifierOptions> = {}) => {
  const failures: AlertFailure[] = [];
  const sent: SentRequest[] = [];
  const configured = createNotifierFromConfig({
    targets,
    cwd: dir,
    env: { PATH: process.env.PATH },
    secrets: [SECRET],
    fetchFn: (url, init) => {
      sent.push({ url: url as string, init: init ?? {} });
      return Promise.resolve(new Response(null, { status: 204 }));
    },
    onFailure: (failure) => failures.push(failure),
    ...options,
  });
  return { ...configured, failures, sent };
};

describe("GitHub Actions step summary target", () => {
  it("appends each alert to the job's summary file", async () => {
    const summary = join(dir, "summary.md");
    const { notifier, failures } = setup([{ type: "github-summary" }], { env: { GITHUB_STEP_SUMMARY: summary } });
    await notifier.notify(published);
    await notifier.notify(blocked);

    const text = readFileSync(summary, "utf8");
    expect(failures).toEqual([]);
    expect(text).toContain("pull/17");
    expect(text).toContain("checks-failed: printed [redacted]");
    expect(text).not.toContain(SECRET);
  });

  it("warns up front when the run is not inside GitHub Actions", () => {
    const { warnings } = setup([{ type: "github-summary" }]);
    expect(warnings).toEqual([expect.stringContaining("GITHUB_STEP_SUMMARY")]);
  });
});

describe("webhook target", () => {
  it("posts redacted JSON with configured headers and refuses to follow redirects", async () => {
    const { notifier, sent, failures } = setup(
      [
        {
          type: "webhook",
          url: "https://hooks.example.invalid/alerts",
          headers: { "X-Source": "runner" },
          headerEnv: { Authorization: "ALERT_AUTH" },
        },
      ],
      { env: { ALERT_AUTH: "Bearer dummy-alert-token" } },
    );
    await notifier.notify(blocked);

    expect(failures).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://hooks.example.invalid/alerts");
    expect(sent[0]?.init).toMatchObject({ method: "POST", redirect: "error" });
    const headers = new Headers(sent[0]?.init.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-source")).toBe("runner");
    expect(headers.get("authorization")).toBe("Bearer dummy-alert-token");
    const body = sent[0]?.init.body as string;
    expect(body).not.toContain(SECRET);
    expect(JSON.parse(body)).toMatchObject({ event: "blocked", displayId: "#42" });
  });

  it("reads a secret URL from the environment and never repeats it in an error", async () => {
    const url = "https://hooks.example.invalid/dummy-path-token-1234";
    const { notifier, sent, failures } = setup([{ type: "webhook", urlEnv: "ALERT_URL" }], {
      env: { ALERT_URL: url },
      fetchFn: () => Promise.reject(new Error(`connect failed: ${url}`)),
    });
    await notifier.notify(published);
    expect(sent).toEqual([]);
    expect(failures[0]?.error).toContain("connect failed");
    expect(failures[0]?.error).not.toContain("dummy-path-token-1234");
  });

  it("reports a refusal from the receiver without throwing", async () => {
    const { notifier, failures } = setup([{ type: "webhook", url: "https://hooks.example.invalid/alerts" }], {
      fetchFn: () => Promise.resolve(new Response("no", { status: 403 })),
    });
    await expect(notifier.notify(published)).resolves.toBeUndefined();
    expect(failures).toEqual([{ target: "webhook", event: "pr-published", error: expect.stringContaining("403") as string }]);
  });

  it("warns up front about a missing variable or a plain http URL, and sends nothing", async () => {
    const { notifier, warnings, sent } = setup(
      [
        { type: "webhook", urlEnv: "ALERT_URL" },
        { type: "webhook", url: "https://hooks.example.invalid/a", headerEnv: { Authorization: "MISSING_AUTH" } },
      ],
      { env: { ALERT_URL: "http://hooks.example.invalid/a" } },
    );
    expect(warnings).toEqual([expect.stringContaining("https://"), expect.stringContaining("MISSING_AUTH")]);
    await notifier.notify(published);
    expect(sent).toEqual([]);
  });
});

describe("local target", () => {
  it("appends alerts to a file and runs an optional command that gets the alert as data, never as shell text", async () => {
    const { notifier, failures } = setup([
      {
        type: "local",
        file: "alerts.log",
        command: `printf '%s|%s' "$SANDCASTLE_ALERT_TITLE" "$SANDCASTLE_ALERT_MESSAGE" > "${dir}/desktop.txt"; cat > "${dir}/stdin.json"`,
      },
    ]);
    await notifier.notify(blocked);
    await notifier.notify(published);

    expect(failures).toEqual([]);
    const lines = readFileSync(join(dir, "alerts.log"), "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(readFileSync(join(dir, "desktop.txt"), "utf8")).toContain("#42");
    expect(JSON.parse(readFileSync(join(dir, "stdin.json"), "utf8"))).toMatchObject({ event: "pr-published", prNumber: 17 });
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });

  it("works with no command on any platform, using a default file", async () => {
    const { notifier, failures } = setup([{ type: "local" }]);
    await notifier.notify(published);
    expect(failures).toEqual([]);
    expect(readFileSync(join(dir, ".sandcastle", "logs", "alerts.log"), "utf8")).toContain("pull/17");
  });

  it("still writes the file when the command fails, and reports the failure", async () => {
    const { notifier, failures } = setup([{ type: "local", file: "alerts.log", command: `echo ${SECRET} >&2; exit 3` }]);
    await notifier.notify(published);
    expect(readFileSync(join(dir, "alerts.log"), "utf8")).toContain("pull/17");
    expect(failures[0]?.error).toContain("exited with 3");
    expect(failures[0]?.error).not.toContain(SECRET);
  });

  it("keeps host credentials out of the alert command's environment", async () => {
    const { notifier } = setup([{ type: "local", command: `env > "${dir}/env.txt"` }], {
      env: { PATH: process.env.PATH, HOME: "/home/example", GITHUB_TOKEN: "dummy-github-token", ANTHROPIC_API_KEY: "dummy-key-000000" },
    });
    await notifier.notify(published);
    const env = readFileSync(join(dir, "env.txt"), "utf8");
    expect(env).toContain("HOME=/home/example");
    expect(env).not.toContain("dummy-");
  });

  it("refuses local alert files that traverse outside the workspace or escape via symlink (STD-5)", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "sandcastle-notifier-outside-"));
    try {
      const linkDir = join(dir, "escape-link");
      symlinkSync(outsideDir, linkDir);
      const { notifier, warnings } = setup([
        { type: "local", file: "../outside.log" },
        { type: "local", file: join(outsideDir, "abs.log") },
        { type: "local", file: "escape-link/via-symlink.log" },
      ]);
      expect(warnings.length).toBe(3);
      await notifier.notify(published);
      expect(existsSync(join(outsideDir, "abs.log"))).toBe(false);
      expect(existsSync(join(outsideDir, "via-symlink.log"))).toBe(false);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("notifier configuration", () => {
  const parseTargets = (targets: unknown) => parseRunnerConfig({ schemaVersion: 1, notifier: { targets } });

  it("accepts webhook headers, environment-held secrets, and a local file and command", () => {
    const targets = [
      { type: "webhook", urlEnv: "ALERT_URL", headers: { "X-Source": "runner" }, headerEnv: { Authorization: "ALERT_AUTH" } },
      { type: "local", file: "alerts.log", command: "notify-me" },
    ];
    const parsed = parseTargets(targets);
    expect(parsed.ok && parsed.config.notifier.targets).toEqual(targets);
  });

  it.each([
    ["no URL at all", { type: "webhook" }, "notifier.targets[0].url"],
    ["both URL forms", { type: "webhook", url: "https://a.example.invalid", urlEnv: "X" }, "notifier.targets[0].url"],
    ["plain http", { type: "webhook", url: "http://a.example.invalid" }, "notifier.targets[0].url"],
    [
      "a credential written into the committed file",
      { type: "webhook", url: "https://a.example.invalid", headers: { Authorization: "Bearer dummy-token" } },
      "notifier.targets[0].headers.Authorization",
    ],
    [
      "a header value that smuggles a second header",
      { type: "webhook", url: "https://a.example.invalid", headers: { "X-A": "a\r\nX-B: b" } },
      "notifier.targets[0].headers.X-A",
    ],
    [
      "sending a model or GitHub credential to a webhook",
      { type: "webhook", url: "https://a.example.invalid", headerEnv: { Authorization: "GITHUB_TOKEN" } },
      "notifier.targets[0].headerEnv.Authorization",
    ],
    ["an empty command", { type: "local", command: " " }, "notifier.targets[0].command"],
  ])("refuses %s", (_name, target, path) => {
    const parsed = parseTargets([target]);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.map((issue) => issue.path)).toContain(path);
  });
});
