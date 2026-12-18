/** Pure decisions behind `run --profile local`. I/O lives in `src/adapters/local-profile.ts`. */
import type { NotificationEvent } from "./engine-ports.ts";
import { shortSha } from "./primitives.ts";

/** The `owner/name` of a github.com remote URL, or undefined for any other host. */
export const gitHubSlugFromRemoteUrl = (url: string): string | undefined => {
  const match = /^(?:https:\/\/(?:[^@/]+@)?|ssh:\/\/git@|git@)github\.com[/:]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(
    url.trim(),
  );
  return match === null ? undefined : `${match[1] ?? ""}/${match[2] ?? ""}`;
};

/** Expands `~` and makes a mount source absolute. Docker would treat a relative source as a named volume. */
export const expandMountSource = (source: string, { home, repoDir }: { home: string | undefined; repoDir: string }): string => {
  if (home !== undefined && (source === "~" || source.startsWith("~/"))) return `${home}${source.slice(1)}`;
  return source.startsWith("/") ? source : `${repoDir}/${source}`;
};

/** One line for the person watching the terminal, or undefined for events the final summary covers. */
export const describeProgress = (event: NotificationEvent): string | undefined => {
  switch (event.type) {
    case "run-started":
      return `Working on ${event.branch} (attempt ${String(event.attempt)}).`;
    case "checkpoint-resumed":
      return `Resuming from the "${event.stage}" checkpoint.`;
    case "checkpoint-invalidated":
      return `Starting over: the saved checkpoint no longer applies (${event.detail}).`;
    case "ready-for-review":
      return `The check passed at ${shortSha(event.headSha)}.`;
    case "approved":
      return `The reviewer approved ${shortSha(event.headSha)}.`;
    default:
      return undefined;
  }
};
