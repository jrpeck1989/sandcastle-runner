/**
 * Pure rendering and fan-out for run alerts.
 *
 * Two events ask for a person's attention: a published PR and a blocked ticket.
 * Every renderer redacts known secrets first and truncates second, and the
 * composite notifier contains every delivery failure so an alert can never
 * change the result of a run.
 *
 * Pure core module: adapters in `src/adapters/notifiers.ts` do the I/O.
 */
import { errorMessage, withDeadline } from "./bounded-sandbox.ts";
import type { NotificationEvent, Notifier } from "./engine-ports.ts";
import { shortSha } from "./primitives.ts";
import { fenceSafe, redactSecrets, sanitise } from "./redaction.ts";

export type AlertEvent = Extract<NotificationEvent, { readonly type: "pr-published" | "blocked" }>;

/** The events that reach a person. The rest of the engine's events are progress only. */
export const isAlertEvent = (event: NotificationEvent): event is AlertEvent =>
  event.type === "pr-published" || event.type === "blocked";

/** Longest excerpt of one block reason in any alert. */
export const ALERT_EXCERPT_CHARS = 500;
/** Desktop notification bodies are cut short by most desktops well before this. */
export const DESKTOP_ALERT_MAX_CHARS = 240;
export const DEFAULT_ALERT_TIMEOUT_MS = 15_000;
export const WEBHOOK_PAYLOAD_VERSION = 1;

const pad = (value: number): string => String(value).padStart(2, "0");

/** `YYYY-MM-DD HH:MM` on this machine's clock. */
export const formatLocalStamp = (date: Date): string =>
  `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;

/** ISO 8601 on this machine's clock with its UTC offset. */
export const formatLocalIsoStamp = (date: Date): string => {
  const offset = -date.getTimezoneOffset();
  const size = Math.abs(offset);
  const zone = `${offset < 0 ? "-" : "+"}${pad(Math.floor(size / 60))}:${pad(size % 60)}`;
  return `${formatLocalStamp(date).replace(" ", "T")}:${pad(date.getSeconds())}${zone}`;
};

export type WebhookUrlValidation =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: string };

/** Accepts only `https://` URLs without embedded credentials. The reason never repeats the URL, which may hold a token. */
export const validateWebhookUrl = (raw: string): WebhookUrlValidation => {
  if (/\s/.test(raw) || !URL.canParse(raw)) return { ok: false, reason: "the webhook URL is not a valid URL" };
  const url = new URL(raw);
  if (url.protocol !== "https:") return { ok: false, reason: "the webhook URL must use https://" };
  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "the webhook URL must not embed a user name or password; send a header instead" };
  }
  return { ok: true, url: raw };
};

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const clip = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;

const titleFor = (event: AlertEvent): string =>
  event.type === "pr-published"
    ? `${event.displayId}: PR #${String(event.prNumber)} ${event.action}`
    : `${event.displayId} is blocked and needs a person`;

/** One redacted line saying what happened and where to look. */
const messageFor = (event: AlertEvent, secrets: readonly string[]): string =>
  redactSecrets(
    event.type === "pr-published"
      ? `Ready for human review: ${event.prUrl} (${event.branch} at ${shortSha(event.headSha)})`
      : event.reasons.map(({ code, detail }) => `${code}: ${oneLine(sanitise(detail, secrets, ALERT_EXCERPT_CHARS))}`).join("; "),
    secrets,
  );

export interface WebhookPayload {
  readonly schemaVersion: typeof WEBHOOK_PAYLOAD_VERSION;
  readonly event: AlertEvent["type"];
  /** Whole alert as one line of text, for receivers that only show text. */
  readonly text: string;
  readonly repositoryId: string;
  readonly ticketId: string;
  readonly displayId: string;
  readonly branch: string;
  readonly headSha: string | null;
  readonly runId: string;
  readonly runUrl?: string;
  readonly timestamp: string;
  readonly localTimestamp: string;
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly action?: "created" | "updated" | "reused";
  readonly baseBranch?: string;
  readonly recoveryRef?: string;
  readonly reasons?: readonly { readonly code: string; readonly detail: string }[];
}

export const buildWebhookPayload = (event: AlertEvent, secrets: readonly string[]): WebhookPayload => {
  const safe = (text: string): string => redactSecrets(text, secrets);
  return {
    schemaVersion: WEBHOOK_PAYLOAD_VERSION,
    event: event.type,
    text: `${safe(titleFor(event))}. ${messageFor(event, secrets)}`,
    repositoryId: safe(event.repositoryId),
    ticketId: safe(event.ticketId),
    displayId: safe(event.displayId),
    branch: safe(event.branch),
    headSha: event.headSha,
    runId: safe(event.runId),
    ...(event.runUrl === undefined ? {} : { runUrl: safe(event.runUrl) }),
    timestamp: event.timestamp,
    localTimestamp: formatLocalIsoStamp(new Date(event.timestamp)),
    ...(event.type === "pr-published"
      ? {
          prNumber: event.prNumber,
          prUrl: safe(event.prUrl),
          action: event.action,
          baseBranch: safe(event.baseBranch),
        }
      : {
          ...(event.recoveryRef === undefined ? {} : { recoveryRef: safe(event.recoveryRef) }),
          reasons: event.reasons.map(({ code, detail }) => ({
            code,
            detail: sanitise(detail, secrets, ALERT_EXCERPT_CHARS),
          })),
        }),
  };
};

/** One line for the append-only local alert file. */
export const renderLocalAlertEntry = (event: AlertEvent, secrets: readonly string[]): string => {
  const stamp = formatLocalStamp(new Date(event.timestamp));
  const where = event.type === "blocked" && event.recoveryRef !== undefined ? ` (work saved at ${event.recoveryRef})` : "";
  return `${oneLine(`[${stamp}] ${redactSecrets(`${event.repositoryId} ${titleFor(event)}`, secrets)}. ${messageFor(event, secrets)}${redactSecrets(where, secrets)}`)}\n`;
};

export interface DesktopAlert {
  readonly title: string;
  readonly message: string;
}

export const renderDesktopAlert = (event: AlertEvent, secrets: readonly string[]): DesktopAlert => ({
  title: clip(oneLine(redactSecrets(titleFor(event), secrets)), DESKTOP_ALERT_MAX_CHARS),
  message: clip(oneLine(messageFor(event, secrets)), DESKTOP_ALERT_MAX_CHARS),
});

/** Markdown section for a GitHub Actions step summary. Agent-written text stays inside one code fence. */
export const renderStepSummaryAlert = (event: AlertEvent, secrets: readonly string[]): string => {
  const safe = (text: string): string => redactSecrets(text, secrets);
  const facts =
    event.type === "pr-published"
      ? [
          `- **Pull request:** [PR #${String(event.prNumber)}](${safe(event.prUrl)}) (${event.action})`,
          `- **Branch:** \`${safe(event.branch)}\` into \`${safe(event.baseBranch)}\``,
        ]
      : [
          `- **Branch:** \`${safe(event.branch)}\``,
          ...(event.recoveryRef === undefined ? [] : [`- **Work saved at:** \`${safe(event.recoveryRef)}\``]),
        ];
  const reasons =
    event.type === "blocked"
      ? [
          "",
          "```text",
          ...event.reasons.map(({ code, detail }) => `${code}: ${fenceSafe(detail, secrets, ALERT_EXCERPT_CHARS)}`),
          "```",
        ]
      : [];
  return [
    `### ${safe(titleFor(event))}`,
    "",
    ...facts,
    ...(event.headSha === null ? [] : [`- **Commit:** \`${shortSha(event.headSha)}\``]),
    `- **Time:** ${formatLocalStamp(new Date(event.timestamp))}`,
    ...reasons,
    "",
  ].join("\n");
};

export interface NamedNotifier {
  readonly name: string;
  readonly notifier: Notifier;
}

export interface AlertFailure {
  readonly target: string;
  readonly event: AlertEvent["type"];
  /** Redacted error text. */
  readonly error: string;
}

export interface CompositeNotifierOptions {
  readonly secrets?: readonly string[];
  /** Longest wait for any one target, so a dead receiver cannot hang a run. */
  readonly timeoutMs?: number;
  readonly onFailure?: (failure: AlertFailure) => void;
}

/** Sends every alert event to every target at once. Never rejects. */
export const createCompositeNotifier = (
  targets: readonly NamedNotifier[],
  options: CompositeNotifierOptions = {},
): Notifier => ({
  notify: async (event) => {
    if (!isAlertEvent(event)) return;
    await Promise.all(
      targets.map(async ({ name, notifier }) => {
        try {
          await withDeadline(`${name} alert`, options.timeoutMs ?? DEFAULT_ALERT_TIMEOUT_MS, () => notifier.notify(event));
        } catch (error) {
          try {
            options.onFailure?.({
              target: name,
              event: event.type,
              error: sanitise(errorMessage(error), options.secrets ?? [], ALERT_EXCERPT_CHARS),
            });
          } catch {
            // A broken failure logger must not break the run either.
          }
        }
      }),
    );
  },
});
