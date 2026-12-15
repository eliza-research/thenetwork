import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-arabic-indic-digits", () => {
  test("bloo-phone-arabic-indic-digits", () => {
    expect(toE164("+\u0661\u0665\u0665\u0665\u0661\u0662\u0663\u0664\u0665\u0666\u0667")).toBe("+15551234567");
    expect(normalizeAddress("+15551234567")).toBe("+15551234567");
    expect(toE164("+15551234567")).toBe("+15551234567");
  });
});
