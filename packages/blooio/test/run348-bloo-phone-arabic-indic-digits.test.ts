import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-arabic-indic-digits", () => {
  test("bloo-phone-arabic-indic-digits", () => {
    expect(toE164("+\u0661\u0665\u0665\u0665\u0661\u0662\u0663\u0664\u0665\u0666\u0667")).toBe("+15551234567");
    expect(normalizeAddress("+15551234567")).toBe("+15551234567");
    expect(toE164("+15551234567")).toBe("+15551234567");
  });
  test("run349 follow-up", () => {
    expect(toE164("+\u06f1\u06f5\u06f5\u06f5\u06f1\u06f2\u06f3\u06f4\u06f5\u06f6\u06f7")).toBe("+15551234567");
    expect(normalizeAddress("+\u0661\u0665\u0665\u0665\u0661\u0662\u0663\u0664\u0665\u0666\u0667")).toBe("+15551234567");
  });
});
