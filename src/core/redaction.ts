/**
 * Secret extraction, ANSI stripping, and redact-before-truncate helpers for
 * logs, diagnostics, and summaries.
 */
import { SECRET_NAME } from "./secret-names.ts";

const MIN_SECRET_LENGTH = 6;
const REDACTED = "[redacted]";
export const DEFAULT_MAX_CHARS = 2_000;

// eslint-disable-next-line no-control-regex -- stripping terminal escape sequences is intentional
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

const FALLBACK_SECRET_SHAPES: readonly RegExp[] = [
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bsk-or-v1-[A-Za-z0-9]{16,}/g,
  /\bsk-proj-[A-Za-z0-9_-]{16,}/g,
  /\blin_api_[A-Za-z0-9]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
];

/** Extracts values from environment variables whose names look secret. Ordinary values are left alone. */
export const secretValuesFrom = (env: Readonly<Record<string, string | undefined>>): string[] =>
  Object.entries(env)
    .filter(([key, value]) => SECRET_NAME.test(key) && value !== undefined && value.trim().length >= MIN_SECRET_LENGTH)
    .map(([, value]) => value as string);

/**
 * Strips ANSI colour codes, redacts known secrets (longest-first) and known
 * provider token shapes, then truncates. Redacting before truncating prevents
 * a secret straddling the truncation boundary from leaking its prefix.
 */
export const sanitise = (text: string, secrets: readonly string[], maxChars = DEFAULT_MAX_CHARS): string => {
  let out = text.replace(ANSI, "");
  const uniqueSecrets = [...new Set(secrets.filter((value) => value.trim().length >= MIN_SECRET_LENGTH))].sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of uniqueSecrets) {
    out = out.split(secret).join(REDACTED);
  }
  for (const pattern of FALLBACK_SECRET_SHAPES) {
    out = out.replace(pattern, REDACTED);
  }
  if (out.length > maxChars) {
    out = `${out.slice(0, maxChars)}… [truncated ${out.length - maxChars} characters]`;
  }
  return out;
};

/** Sanitises text for a fenced code block so it cannot close the fence early. */
export const fenceSafe = (text: string, secrets: readonly string[], maxChars = DEFAULT_MAX_CHARS): string =>
  sanitise(text, secrets, maxChars).trimEnd().replaceAll("```", "'''");
