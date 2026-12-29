import { describe, expect, it } from "vitest";
import { antigravityTokensWithin, isAntigravitySubscriptionToken } from "../src/core/antigravity-credential.ts";
import { sanitise } from "../src/core/redaction.ts";
import { antigravitySignIn, base64, FAKE_ACCESS_TOKEN, FAKE_REFRESH_TOKEN } from "./helpers/antigravity-sign-in.ts";

const wrapped = (text: string): string => text.replace(/(.{76})/g, "$1\n");

describe("Antigravity subscription credential", () => {
  it.each([
    ["raw JSON", antigravitySignIn()],
    ["pretty-printed JSON", `${antigravitySignIn(2)}\n`],
    ["base64", base64(antigravitySignIn())],
    ["line-wrapped base64", `${wrapped(base64(antigravitySignIn()))}\n`],
  ])("reads a sign-in file stored as %s", (_form, value) => {
    expect(isAntigravitySubscriptionToken(value)).toBe(true);
    expect(antigravityTokensWithin(value)).toEqual([FAKE_ACCESS_TOKEN, FAKE_REFRESH_TOKEN]);
  });

  it.each([
    ["nothing", ""],
    ["a bare token", FAKE_REFRESH_TOKEN],
    ["truncated JSON", antigravitySignIn().slice(0, -5)],
    ["truncated base64", base64(antigravitySignIn()).slice(0, 41)],
    ["base64 of something else", base64("not json")],
    ["JSON without a token", JSON.stringify({ refresh_token: FAKE_REFRESH_TOKEN })],
    ["a token without a refresh token", JSON.stringify({ token: { access_token: FAKE_ACCESS_TOKEN } })],
    ["a blank refresh token", JSON.stringify({ token: { refresh_token: " " } })],
  ])("rejects %s", (_form, value) => {
    expect(isAntigravitySubscriptionToken(value)).toBe(false);
  });

  it.each([
    ["raw", antigravitySignIn(2)],
    ["base64", base64(antigravitySignIn())],
  ])("redacts the stored secret and each token inside it (%s)", (_form, secret) => {
    const out = sanitise(`all=${secret} refresh=${FAKE_REFRESH_TOKEN} access=${FAKE_ACCESS_TOKEN}`, [secret]);
    expect(out).toBe("all=[redacted] refresh=[redacted] access=[redacted]");
  });

  it("redacts Google tokens that agy obtained after the run started", () => {
    const access = ["ya", "29.", "a".repeat(24)].join("");
    const refresh = ["1", "//0", "b".repeat(24)].join("");
    expect(sanitise(`access=${access} refresh=${refresh}`, [])).toBe("access=[redacted] refresh=[redacted]");
  });
});
