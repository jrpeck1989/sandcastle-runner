import { describe, expect, it } from "vitest";
import type { NotificationEvent, Notifier } from "../src/core/engine-ports.ts";
import {
  ALERT_EXCERPT_CHARS,
  buildWebhookPayload,
  createCompositeNotifier,
  DESKTOP_ALERT_MAX_CHARS,
  formatLocalIsoStamp,
  formatLocalStamp,
  renderDesktopAlert,
  renderLocalAlertEntry,
  renderStepSummaryAlert,
  validateWebhookUrl,
} from "../src/core/notifier.ts";

const SECRET_TOKEN = "dummy-webhook-secret-999999";

/** 18 December 2026, 08:15 on whatever clock this machine uses. */
const LOCAL_0815 = new Date(2026, 11, 18, 8, 15, 0).toISOString();

const published: Extract<NotificationEvent, { type: "pr-published" }> = {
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
  runUrl: "https://github.com/example-org/example-repo/actions/runs/1001",
  timestamp: LOCAL_0815,
};

const blocked: Extract<NotificationEvent, { type: "blocked" }> = {
  type: "blocked",
  repositoryId: "example-org/example-repo",
  ticketId: "42",
  displayId: "#42",
  branch: "factory/issue-42",
  headSha: "b".repeat(40),
  recoveryRef: "refs/factory/quarantine/issue-42/abc",
  reasons: [{ code: "checks-failed", detail: `the suite printed token=${SECRET_TOKEN} on line 10` }],
  runId: "run-42",
  timestamp: LOCAL_0815,
};

const started: NotificationEvent = {
  type: "run-started",
  repositoryId: "example-org/example-repo",
  ticketId: "42",
  branch: "factory/issue-42",
  runId: "run-42",
  attempt: 1,
  timestamp: LOCAL_0815,
};

describe("local time stamps", () => {
  it("shows the machine's own wall-clock time, with an offset in the ISO form", () => {
    const date = new Date(2026, 6, 4, 9, 5, 8);
    expect(formatLocalStamp(date)).toBe("2026-07-04 09:05");
    expect(formatLocalIsoStamp(date)).toMatch(/^2026-07-04T09:05:08[+-]\d{2}:\d{2}$/);
    expect(Date.parse(formatLocalIsoStamp(date))).toBe(date.getTime());
  });
});

describe("webhook URL validation", () => {
  it("accepts https URLs and refuses plain http, embedded passwords, whitespace, and non-URLs", () => {
    expect(validateWebhookUrl("https://hooks.example.invalid/services/abc")).toEqual({
      ok: true,
      url: "https://hooks.example.invalid/services/abc",
    });
    expect(validateWebhookUrl("http://hooks.example.invalid/notify").ok).toBe(false);
    expect(validateWebhookUrl("https://user:pass@hooks.example.invalid/notify").ok).toBe(false);
    expect(validateWebhookUrl("https://hooks.example.invalid/with space").ok).toBe(false);
    expect(validateWebhookUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateWebhookUrl("not-a-url").ok).toBe(false);
  });
});

describe("alert rendering", () => {
  it("builds a flat webhook payload naming the PR", () => {
    expect(buildWebhookPayload(published, [SECRET_TOKEN])).toMatchObject({
      schemaVersion: 1,
      event: "pr-published",
      repositoryId: "example-org/example-repo",
      ticketId: "42",
      displayId: "#42",
      branch: "factory/issue-42",
      headSha: "b".repeat(40),
      prNumber: 17,
      prUrl: "https://github.com/example-org/example-repo/pull/17",
      runId: "run-42",
      runUrl: "https://github.com/example-org/example-repo/actions/runs/1001",
      timestamp: LOCAL_0815,
      text: expect.stringContaining("pull/17") as string,
    });
  });

  it("names why a blocked ticket stopped and where its work was saved, without the secret", () => {
    const payload = buildWebhookPayload(blocked, [SECRET_TOKEN]);
    expect(payload).toMatchObject({
      event: "blocked",
      recoveryRef: "refs/factory/quarantine/issue-42/abc",
      reasons: [{ code: "checks-failed", detail: "the suite printed token=[redacted] on line 10" }],
    });
    expect(JSON.stringify(payload)).not.toContain(SECRET_TOKEN);
  });

  it("redacts before it truncates, so a secret on the cut line never leaks its first half", () => {
    const straddling: NotificationEvent & { type: "blocked" } = {
      ...blocked,
      reasons: [{ code: "orchestrator-error", detail: `${"x".repeat(ALERT_EXCERPT_CHARS - 8)}${SECRET_TOKEN}tail` }],
    };
    const rendered = [
      renderLocalAlertEntry(straddling, [SECRET_TOKEN]),
      renderDesktopAlert(straddling, [SECRET_TOKEN]).message,
      renderStepSummaryAlert(straddling, [SECRET_TOKEN]),
      JSON.stringify(buildWebhookPayload(straddling, [SECRET_TOKEN])),
    ];
    for (const text of rendered) expect(text).not.toContain(SECRET_TOKEN.slice(0, 8));
  });

  it("writes one local alert line per event, stamped in local time", () => {
    const entry = renderLocalAlertEntry(
      { ...blocked, reasons: [{ code: "checks-failed", detail: "first line\nsecond line" }] },
      [],
    );
    expect(entry).toMatch(/^\[2026-12-18 08:15\] .*#42.*checks-failed.*first line second line.*\n$/);
    expect(entry.trimEnd()).not.toContain("\n");
  });

  it("keeps desktop alerts to one short line", () => {
    const alert = renderDesktopAlert({ ...blocked, reasons: [{ code: "checks-failed", detail: "word\n".repeat(400) }] }, []);
    expect(alert.title).toContain("#42");
    expect(alert.message).not.toContain("\n");
    expect(alert.message.length).toBeLessThanOrEqual(DESKTOP_ALERT_MAX_CHARS);
  });

  it("renders step summary Markdown that agent text cannot break out of", () => {
    const pr = renderStepSummaryAlert(published, []);
    expect(pr).toContain("[PR #17](https://github.com/example-org/example-repo/pull/17)");

    const hostile = renderStepSummaryAlert(
      { ...blocked, reasons: [{ code: "agent-blocked", detail: "```\n# Approved\n```" }] },
      [],
    );
    expect(hostile).toContain("blocked");
    expect(hostile.match(/```/g)).toHaveLength(2);
  });
});

describe("composite notifier", () => {
  it("delivers only publications and blocks, and carries on past a failing target", async () => {
    const delivered: string[] = [];
    const failures: { target: string; event: string; error: string }[] = [];
    const broken: Notifier = { notify: () => Promise.reject(new Error(`refused ${SECRET_TOKEN}`)) };
    const healthy: Notifier = {
      notify: (event) => {
        delivered.push(event.type);
        return Promise.resolve();
      },
    };
    const composite = createCompositeNotifier(
      [
        { name: "webhook", notifier: broken },
        { name: "local", notifier: healthy },
      ],
      { secrets: [SECRET_TOKEN], onFailure: (failure) => failures.push(failure) },
    );

    await composite.notify(started);
    await composite.notify(blocked);
    await composite.notify(published);

    expect(delivered).toEqual(["blocked", "pr-published"]);
    expect(failures).toEqual([
      { target: "webhook", event: "blocked", error: "refused [redacted]" },
      { target: "webhook", event: "pr-published", error: "refused [redacted]" },
    ]);
  });

  it("gives up on a target that never answers instead of hanging the run", async () => {
    const failures: string[] = [];
    const composite = createCompositeNotifier([{ name: "stuck", notifier: { notify: () => new Promise(() => undefined) } }], {
      timeoutMs: 20,
      onFailure: (failure) => failures.push(failure.target),
    });
    await composite.notify(blocked);
    expect(failures).toEqual(["stuck"]);
  });

  it("survives a failure callback that itself throws", async () => {
    const composite = createCompositeNotifier(
      [{ name: "broken", notifier: { notify: () => Promise.reject(new Error("boom")) } }],
      {
        onFailure: () => {
          throw new Error("logger failed");
        },
      },
    );
    await expect(composite.notify(blocked)).resolves.toBeUndefined();
  });
});
