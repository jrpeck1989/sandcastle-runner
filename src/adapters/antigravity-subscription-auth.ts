/**
 * Signs `agy` in with a personal subscription inside a fresh container.
 *
 * `agy` 1.6 reads subscription credentials only from its home directory, and
 * needs two files there: the sign-in file itself, and an empty `-session` file
 * without which it reports "not signed in". It refreshes the hourly access
 * token by itself. Google does not rotate the refresh token, so the same stored
 * secret keeps working in later containers.
 *
 * The file layout is undocumented and belongs to the pinned `agy`. Recheck this
 * file whenever the `agy` pin moves.
 */
import { shellQuote } from "./shell-quote.ts";

/** Printed to stdout, the only stream Sandcastle passes on, in the form the stream reader takes for an `agy` error. */
const STAGING_FAILED = `AGY_ERROR: ${JSON.stringify({
  short_error: "could not store the Antigravity sign-in file in the sandbox home directory",
  status: "UNAUTHENTICATED",
})}`;

/**
 * Wraps a command so it runs signed in with the credential held in `envVar`.
 * The value is only ever read from the environment, so it never appears in the
 * command. The files are removed on exit, and the command's exit code is kept.
 */
export const withSubscriptionAuth = (command: string, envVar: string): string =>
  [
    'agy_auth="$HOME/.gemini/antigravity-cli/antigravity-oauth-token-unified"',
    `trap 'rm -f "$agy_auth" "$agy_auth-session"' EXIT`,
    // In a subshell, so the umask does not reach the files the agent writes.
    "(",
    "  umask 077",
    '  mkdir -p "$HOME/.gemini/antigravity-cli" && rm -f "$agy_auth" "$agy_auth-session" &&',
    `  case "$${envVar}" in`,
    `    *'{'*) printf '%s' "$${envVar}" > "$agy_auth" ;;`,
    `    *) printf '%s' "$${envVar}" | tr -d '[:space:]' | base64 -d > "$agy_auth" ;;`,
    '  esac && : > "$agy_auth-session" && chmod 600 "$agy_auth" "$agy_auth-session"',
    `) || { echo ${shellQuote(STAGING_FAILED)}; exit 1; }`,
    `unset ${envVar}`,
    command,
  ].join("\n");
