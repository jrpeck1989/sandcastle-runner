/**
 * Secret extraction, ANSI stripping, and redact-before-truncate helpers for
 * logs, diagnostics, and summaries.
 */
import { antigravityTokensWithin } from "./antigravity-credential.ts";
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
  // Google OAuth access and refresh tokens. `agy` mints new access tokens that no stored secret contains.
  /\bya29\.[A-Za-z0-9._-]{20,}/g,
  /\b1\/\/0[A-Za-z0-9_-]{20,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
];

/** Extracts values from environment variables whose names look secret. Ordinary values are left alone. */
export const secretValuesFrom = (env: Readonly<Record<string, string | undefined>>): string[] =>
  Object.entries(env)
    .filter(([key, value]) => SECRET_NAME.test(key) && value !== undefined && value.trim().length >= MIN_SECRET_LENGTH)
    .map(([, value]) => value as string);

export interface RedactableValueSources {
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly sandboxEnv?: Readonly<Record<string, string | undefined>>;
  readonly namedSecretKeys?: Iterable<string>;
  readonly extraSecrets?: Iterable<string>;
}

/**
 * Collects every value worth redacting: all non-empty sandbox-forwarded values
 * (agents can see and quote them), secret-named host environment values, any
 * explicitly named secret keys, and caller-supplied extra secrets. Ordinary
 * host variables (`PWD`, `HOME`, `NODE_ENV`, `npm_lifecycle_event`) are excluded
 * so paths and prose are never mangled.
 */
export const collectRedactableValues = ({
  hostEnv = {},
  sandboxEnv = {},
  namedSecretKeys = [],
  extraSecrets = [],
}: RedactableValueSources): string[] => {
  const named = new Set(namedSecretKeys);
  const values = new Set<string>();
  for (const value of Object.values(sandboxEnv)) {
    if (value !== undefined && value.trim().length >= MIN_SECRET_LENGTH) values.add(value);
  }
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value === undefined || value.trim().length < MIN_SECRET_LENGTH) continue;
    if (named.has(key) || SECRET_NAME.test(key)) values.add(value);
  }
  for (const value of extraSecrets) {
    if (value.trim().length >= MIN_SECRET_LENGTH) values.add(value);
  }
  return [...values];
};

/** Removes terminal colour and cursor escape sequences. */
export const stripAnsi = (text: string): string => text.replace(ANSI, "");

/**
 * Strips ANSI colour codes and redacts known secrets (longest-first literal
 * replacement) plus known provider token shapes without truncating.
 */
export const redactSecrets = (text: string, secrets: readonly string[]): string => {
  let out = stripAnsi(text);
  const all = secrets.flatMap((value) => [value, ...antigravityTokensWithin(value)]);
  const uniqueSecrets = [...new Set(all.filter((value) => value.trim().length >= MIN_SECRET_LENGTH))].sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of uniqueSecrets) {
    out = out.split(secret).join(REDACTED);
  }
  for (const pattern of FALLBACK_SECRET_SHAPES) {
    out = out.replace(pattern, REDACTED);
  }
  return out;
};

/**
 * Strips ANSI colour codes, redacts known secrets (longest-first) and known
 * provider token shapes, then truncates. Redacting before truncating prevents
 * a secret straddling the truncation boundary from leaking its prefix.
 */
export const sanitise = (text: string, secrets: readonly string[], maxChars = DEFAULT_MAX_CHARS): string => {
  const out = redactSecrets(text, secrets);
  if (out.length > maxChars) {
    return `${out.slice(0, maxChars)}… [truncated ${out.length - maxChars} characters]`;
  }
  return out;
};

/** Sanitises text for a fenced code block so it cannot close the fence early. */
export const fenceSafe = (text: string, secrets: readonly string[], maxChars = DEFAULT_MAX_CHARS): string =>
  sanitise(text, secrets, maxChars).trimEnd().replaceAll("```", "'''");

/**
 * Redacts every string inside a JSON-like value. Redacting before
 * serialisation also catches secrets that JSON would have escaped.
 */
export const redactStrings = <T>(value: T, secrets: readonly string[]): T => {
  const visit = (entry: unknown): unknown => {
    if (typeof entry === "string") return redactSecrets(entry, secrets);
    if (Array.isArray(entry)) return entry.map(visit);
    if (typeof entry === "object" && entry !== null) {
      return Object.fromEntries(Object.entries(entry).map(([key, inner]) => [key, visit(inner)]));
    }
    return entry;
  };
  return visit(value) as T;
};
