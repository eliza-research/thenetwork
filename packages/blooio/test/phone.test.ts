import { describe, expect, test } from "vitest";
import { isE164, normalizeAddress, toE164 } from "../src/phone.ts";

describe("phone normalization", () => {
  test("normalizes standard E.164, NANP, and 00-prefixed international numbers", () => {
    expect(toE164("+1 (555) 123-4567")).toBe("+15551234567");
    expect(toE164("555-123-4567")).toBe("+15551234567");
    expect(toE164("15551234567")).toBe("+15551234567");
    expect(toE164("00 44 20 7946 0958")).toBe("+442079460958");
    expect(isE164("+15551234567")).toBe(true);
    expect(toE164("user@example.com")).toBeNull();
    expect(toE164("chat:room-1")).toBeNull();
    expect(toE164("abc-123-4567")).toBeNull();
  });

  test("strips invisible Unicode format/bidi characters pasted from iOS Contacts and WhatsApp", () => {
    const variants = [
      "\u202a+1 (555) 123-4567\u202c", // LRE / PDF (iOS Contacts & WhatsApp)
      "\u200e+1 555-123-4567\u200e", // LRM
      "\u2066+1 555 123 4567\u2069", // LRI / PDI
      "\ufeff+1 (555) 123-4567", // BOM / ZWNBSP
      "+1\u200b555\u200b123\u200b4567", // zero-width space
    ];
    for (const raw of variants) {
      expect(toE164(raw)).toBe("+15551234567");
      expect(normalizeAddress(raw)).toBe("+15551234567");
    }
  });

  test("accepts Unicode dash and minus separators in phone numbers", () => {
    const variants = [
      "+1\u2013555\u2013123\u20134567", // en-dash
      "+1\u2014555\u2014123\u20144567", // em-dash
      "+1\u2012555\u2012123\u20124567", // figure dash
      "+1\u2212555\u2212123\u22124567", // minus sign
    ];
    for (const raw of variants) {
      expect(toE164(raw)).toBe("+15551234567");
      expect(normalizeAddress(raw)).toBe("+15551234567");
    }
    expect(normalizeAddress("555\u20131234")).toBe("+5551234");
  });

  test("strips invisible format characters on email and chat addresses while preserving case rules", () => {
    expect(normalizeAddress("\u200eAlice@Example.COM\u200e")).toBe("alice@example.com");
    expect(normalizeAddress("\u202achat:Room-AbC\u202c")).toBe("chat:Room-AbC");
  });
});
