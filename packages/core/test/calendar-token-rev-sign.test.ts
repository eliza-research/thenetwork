import { describe, expect, it } from "vitest";
import { signCalendarToken, verifyCalendarToken } from "../src/runtime/calendar-token.ts";

describe("signCalendarToken rev validation", () => {
  const base = { app: "ntwrk", oppId: "opp1", memberId: "mem1", exp: 2_000_000 };
  it("refuses a negative or fractional rev instead of signing an unverifiable token", () => {
    expect(() => signCalendarToken({ ...base, rev: -1 }, "secret")).toThrow("incomplete");
    expect(() => signCalendarToken({ ...base, rev: 1.5 }, "secret")).toThrow("incomplete");
  });
  it("still signs and verifies a whole non-negative rev", () => {
    const token = signCalendarToken({ ...base, rev: 2 }, "secret");
    expect(verifyCalendarToken(token, "secret", 1_000_000)?.rev).toBe(2);
  });
});

describe("verifyCalendarToken signature spelling", () => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  it("refuses a non-canonical base64url spelling of the same signature", () => {
    const token = signCalendarToken({ app: "ntwrk", oppId: "opp1", memberId: "mem1", exp: 2_000_000 }, "secret");
    expect(verifyCalendarToken(token, "secret", 1_000_000)?.memberId).toBe("mem1");
    // The last signature character carries two data bits; flipping a padding
    // bit decodes to the identical HMAC bytes under a different token string.
    const last = alphabet.indexOf(token[token.length - 1]!);
    const variant = token.slice(0, -1) + alphabet[last ^ 1];
    expect(variant).not.toBe(token);
    expect(verifyCalendarToken(variant, "secret", 1_000_000)).toBeUndefined();
  });
});
