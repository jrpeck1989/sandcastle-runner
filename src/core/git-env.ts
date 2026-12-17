/**
 * The environment orchestrator git commands run with: a strict allow-list of
 * POSIX host variables git needs, and nothing else. Credentials held by the
 * orchestrator never reach git or any subprocess git spawns unless passed
 * explicitly.
 */

/** Host variables git may see: program lookup, home/user, temp dir, locale, proxy, and SSH agent. */
export const GIT_HOST_VARIABLES = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TZ",
  "XDG_CONFIG_HOME",
  "SSH_AUTH_SOCK",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

export const gitEnvironment = (
  host: Readonly<Record<string, string | undefined>>,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const name of GIT_HOST_VARIABLES) {
    const value = host[name];
    if (value !== undefined) env[name] = value;
  }
  // Git must fail rather than wait for interactive terminal input.
  return { ...env, GIT_TERMINAL_PROMPT: "0", ...extra };
};
