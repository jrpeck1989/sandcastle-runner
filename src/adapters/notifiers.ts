/**
 * Alert delivery adapters: GitHub Actions step summary, generic JSON webhook,
 * and a local alert file with an optional desktop command.
 *
 * Configuration mistakes become warnings at startup and delivery errors become
 * `onFailure` calls. Neither ever stops a run.
 */
import { appendFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { isSafeRelativePath, type NotifierTarget } from "../core/config-schema.ts";
import type { Notifier } from "../core/engine-ports.ts";
import {
  buildWebhookPayload,
  createCompositeNotifier,
  DEFAULT_ALERT_TIMEOUT_MS,
  isAlertEvent,
  renderDesktopAlert,
  renderLocalAlertEntry,
  renderStepSummaryAlert,
  validateWebhookUrl,
  type AlertEvent,
  type AlertFailure,
  type NamedNotifier,
} from "../core/notifier.ts";
import { runProcess } from "./process-run.ts";

type HostEnv = Readonly<Record<string, string | undefined>>;

/** `.sandcastle/logs/` is already git-ignored in scaffolded repositories. */
export const DEFAULT_LOCAL_ALERT_FILE = ".sandcastle/logs/alerts.log";

/** Session variables desktop notification tools need on Linux and macOS. None of them is a credential. */
const DESKTOP_COMMAND_VARIABLES = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
] as const;

/** Copies only the named variables that are set. */
export const pickEnv = (env: HostEnv, names: readonly string[]): Record<string, string> => {
  const picked: Record<string, string> = {};
  for (const name of names) {
    const value = env[name];
    if (value !== undefined) picked[name] = value;
  }
  return picked;
};

const onAlert = (deliver: (event: AlertEvent) => void | Promise<void>): Notifier => ({
  notify: async (event) => {
    if (isAlertEvent(event)) await deliver(event);
  },
});

export interface StepSummaryNotifierOptions {
  readonly summaryPath: string;
  readonly secrets: readonly string[];
}

export const createStepSummaryNotifier = ({ summaryPath, secrets }: StepSummaryNotifierOptions): Notifier =>
  onAlert((event) => {
    appendFileSync(summaryPath, `${renderStepSummaryAlert(event, secrets)}\n`);
  });

export interface WebhookNotifierOptions {
  /** Must pass `validateWebhookUrl`. */
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly secrets: readonly string[];
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

export const createWebhookNotifier = (options: WebhookNotifierOptions): Notifier => {
  const checked = validateWebhookUrl(options.url);
  if (!checked.ok) throw new Error(checked.reason);
  const fetchFn = options.fetchFn ?? fetch;
  return onAlert(async (event) => {
    const response = await fetchFn(checked.url, {
      method: "POST",
      headers: { ...options.headers, "Content-Type": "application/json" },
      body: JSON.stringify(buildWebhookPayload(event, options.secrets)),
      // A redirect could carry the headers to another host or down to plain http.
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_ALERT_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`the webhook answered with HTTP ${String(response.status)}`);
  });
};

export interface LocalAlertNotifierOptions {
  readonly file: string;
  /** Shell command run once per alert. It reads the alert from stdin (JSON) or `SANDCASTLE_ALERT_*` variables. */
  readonly command?: string;
  readonly cwd: string;
  readonly env: HostEnv;
  readonly secrets: readonly string[];
  readonly timeoutMs?: number;
}

const isContainedPath = (targetPath: string, rootDir: string): boolean => {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;

  let current = absTarget;
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(current.slice(parent.length).replace(/^[/\\]+/, ""));
    current = parent;
  }
  const realBase = existsSync(current) ? realpathSync(current) : current;
  const resolvedReal = tail.length > 0 ? resolve(realBase, ...tail) : realBase;
  const rel = relative(realRoot, resolvedReal).replace(/\\/g, "/");
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("/");
};

export const createLocalAlertNotifier = (options: LocalAlertNotifierOptions): Notifier =>
  onAlert(async (event) => {
    const problems: string[] = [];
    if (!isContainedPath(options.file, options.cwd)) {
      problems.push(`refused to write alert outside workspace: ${options.file}`);
    } else {
      try {
        mkdirSync(dirname(options.file), { recursive: true });
        appendFileSync(options.file, renderLocalAlertEntry(event, options.secrets), { mode: 0o600 });
      } catch (error) {
        problems.push(`could not write ${options.file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (options.command !== undefined) {
      const { title, message } = renderDesktopAlert(event, options.secrets);
      const run = await runProcess({
        cwd: options.cwd,
        command: options.command,
        stdin: JSON.stringify(buildWebhookPayload(event, options.secrets)),
        env: {
          ...pickEnv(options.env, DESKTOP_COMMAND_VARIABLES),
          SANDCASTLE_ALERT_EVENT: event.type,
          SANDCASTLE_ALERT_TITLE: title,
          SANDCASTLE_ALERT_MESSAGE: message,
          ...(event.type === "pr-published" ? { SANDCASTLE_ALERT_URL: event.prUrl } : {}),
        },
        timeoutMs: options.timeoutMs ?? DEFAULT_ALERT_TIMEOUT_MS - 3_000,
      });
      if (run.timedOut) problems.push("the alert command timed out");
      else if (run.exitCode !== 0) {
        problems.push(`the alert command exited with ${String(run.exitCode ?? run.error)}: ${run.lines.slice(-3).join(" ")}`);
      }
    }
    if (problems.length > 0) throw new Error(problems.join("; "));
  });

export interface ConfiguredNotifierOptions {
  readonly targets: readonly NotifierTarget[];
  readonly cwd: string;
  readonly env: HostEnv;
  readonly secrets: readonly string[];
  readonly fetchFn?: typeof fetch;
  readonly onFailure?: (failure: AlertFailure) => void;
}

export interface ConfiguredNotifier {
  readonly notifier: Notifier;
  /** Targets that cannot work as configured. The run still starts; these targets are skipped. */
  readonly warnings: readonly string[];
}

/** Builds one failure-isolated notifier from the `notifier.targets` section of the project config. */
export const createNotifierFromConfig = (options: ConfiguredNotifierOptions): ConfiguredNotifier => {
  const { cwd, env } = options;
  const warnings: string[] = [];
  const secrets = [...options.secrets];
  const targets: NamedNotifier[] = [];

  // Values read from the environment are secrets to every target, so collect them all first.
  for (const target of options.targets) {
    if (target.type !== "webhook") continue;
    for (const name of [...(target.urlEnv === undefined ? [] : [target.urlEnv]), ...Object.values(target.headerEnv ?? {})]) {
      const value = env[name];
      if (value !== undefined && value !== "") secrets.push(value);
    }
  }

  for (const target of options.targets) {
    switch (target.type) {
      case "github-summary": {
        const summaryPath = env.GITHUB_STEP_SUMMARY;
        if (summaryPath === undefined || summaryPath === "") {
          warnings.push("github-summary alerts are off: GITHUB_STEP_SUMMARY is not set, so this is not a GitHub Actions job.");
        } else {
          targets.push({ name: "github-summary", notifier: createStepSummaryNotifier({ summaryPath, secrets }) });
        }
        break;
      }
      case "webhook": {
        const missing = Object.values(target.headerEnv ?? {}).filter((name) => (env[name] ?? "") === "");
        const url = target.urlEnv === undefined ? target.url : env[target.urlEnv];
        if (url === undefined || url === "") {
          warnings.push(`webhook alerts are off: ${target.urlEnv ?? "the URL"} is not set.`);
          break;
        }
        const checked = validateWebhookUrl(url);
        if (!checked.ok) {
          warnings.push(`webhook alerts are off: ${checked.reason}.`);
          break;
        }
        if (missing.length > 0) {
          warnings.push(`webhook alerts are off: ${missing.join(", ")} is not set.`);
          break;
        }
        const fromEnv = Object.fromEntries(
          Object.entries(target.headerEnv ?? {}).map(([header, name]) => [header, env[name] ?? ""]),
        );
        targets.push({
          name: "webhook",
          notifier: createWebhookNotifier({
            url: checked.url,
            headers: { ...target.headers, ...fromEnv },
            secrets,
            ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
          }),
        });
        break;
      }
      case "local": {
        const relativeFile = target.file ?? DEFAULT_LOCAL_ALERT_FILE;
        if (!isSafeRelativePath(relativeFile)) {
          warnings.push(`local alerts are off: "${relativeFile}" must be a relative path inside the workspace.`);
          break;
        }
        const resolvedFile = resolve(cwd, relativeFile);
        if (!isContainedPath(resolvedFile, cwd)) {
          warnings.push(`local alerts are off: "${relativeFile}" resolves outside the workspace.`);
          break;
        }
        targets.push({
          name: "local",
          notifier: createLocalAlertNotifier({
            file: resolvedFile,
            ...(target.command === undefined ? {} : { command: target.command }),
            cwd,
            env,
            secrets,
          }),
        });
        break;
      }
    }
  }

  return {
    notifier: createCompositeNotifier(targets, {
      secrets,
      ...(options.onFailure === undefined ? {} : { onFailure: options.onFailure }),
    }),
    warnings,
  };
};
