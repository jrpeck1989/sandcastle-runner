/**
 * Pure reader for the Antigravity subscription credential: the contents of
 * `~/.gemini/antigravity-cli/antigravity-oauth-token-unified`, which `agy login`
 * writes. Operators may store it as raw JSON or as base64-encoded JSON; base64
 * survives `.env` files and shells without any escaping.
 *
 * The adapter decodes the same two forms inside the container, telling them
 * apart the same way: base64 never contains `{`.
 */
import { isRecord } from "./primitives.ts";

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const parseTokens = (json: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) && isRecord(parsed.token) ? parsed.token : undefined;
  } catch {
    return undefined;
  }
};

const readTokens = (value: string): Record<string, unknown> | undefined => {
  if (value.includes("{")) return parseTokens(value);
  const encoded = value.replace(/\s+/g, "");
  if (encoded.length % 4 !== 0 || !BASE64.test(encoded)) return undefined;
  return parseTokens(Buffer.from(encoded, "base64").toString("utf8"));
};

/** True when `value` is a sign-in file that `agy` can refresh, as raw or base64-encoded JSON. */
export const isAntigravitySubscriptionToken = (value: string): boolean => {
  const refreshToken = readTokens(value)?.refresh_token;
  return typeof refreshToken === "string" && refreshToken.trim() !== "";
};

/** The tokens inside a sign-in file. Each is a secret on its own, so each must be redacted on its own. */
export const antigravityTokensWithin = (value: string): string[] => {
  const tokens = readTokens(value);
  return [tokens?.access_token, tokens?.refresh_token].filter((token): token is string => typeof token === "string");
};
