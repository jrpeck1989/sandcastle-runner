/** A fake `antigravity-oauth-token-unified` file, with the fields `agy` 1.6 writes. */
export const FAKE_ACCESS_TOKEN = "fake-antigravity-access-token";
export const FAKE_REFRESH_TOKEN = "fake-antigravity-refresh-token";

export const antigravitySignIn = (indent?: number): string =>
  JSON.stringify(
    {
      token: {
        access_token: FAKE_ACCESS_TOKEN,
        token_type: "Bearer",
        refresh_token: FAKE_REFRESH_TOKEN,
        expiry: "2026-12-28T12:00:00Z",
      },
      auth_method: "consumer",
      unified: true,
      id_token_email: "o'brien@example.com",
      tier_display_name: 'Pro "$HOME" `id`',
    },
    null,
    indent,
  );

export const base64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
