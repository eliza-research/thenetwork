import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("phone normalization", () => {
  test("formatting variants of one number share a key", () => {
    expect(toE164("+1 (212) 555-0101")).toBe("+12125550101");
    expect(normalizeAddress("212-555-0101")).toBe("+12125550101");
    expect(normalizeAddress("0012125550101")).toBe("+12125550101");
  });

  test("a parenthesised trunk 0 is not part of the international number", () => {
    expect(toE164("+44 (0)20 7946 0958")).toBe("+442079460958");
    expect(normalizeAddress("0044 (0)20 7946 0958")).toBe("+442079460958");
    expect(toE164("+33 (0)1 42 68 53 00")).toBe("+33142685300");
    expect(toE164("+49 (0)30 901820")).toBe("+4930901820");
    expect(toE164("+31 (0)20 123 4567")).toBe("+31201234567");
    expect(normalizeAddress("00353 (0)1 234 5678")).toBe("+35312345678");
    expect(toE164("(0)20 7946 0958")).toBeNull();
    expect(toE164("+1 (0)212 555 0101")).not.toBe("+12125550101");
  });

  test("significant zeros and digits inside a subscriber number remain part of the address", () => {
    expect(toE164("+48 (0)12 345 6789")).toBe("+480123456789");
    expect(normalizeAddress("0048 (0)12 345 6789")).not.toBe(normalizeAddress("+48 12 345 6789"));
    expect(toE164("+39 (0)6 1234 5678")).toBe("+390612345678");
    expect(normalizeAddress("0039 (0)6 1234 5678")).toBe("+390612345678");
    expect(toE164("+442(0) 7946 0958")).toBe("+442079460958");
    expect(toE164("+44 (0)20 7946 0958")).toBe(toE164("+44 20 7946 0958"));
  });

  test("a misplaced plus is not a spelling of the number it strips to", () => {
    for (const raw of ["212+5550101", "++12125550101", "+1+2125550101", "212 555 0101+", "00+12125550101"]) {
      expect(toE164(raw)).toBeNull();
      expect(normalizeAddress(raw)).not.toBe("+12125550101");
    }
    expect(normalizeAddress("555+0101")).not.toBe("+5550101");
  });

  test("a NANP area or exchange code starting with 0 or 1 is not a plausible number", () => {
    for (const raw of ["012-555-0101", "112-555-0101", "212-055-0101", "212-155-0101", "+1 (212) 055-0101", "0012120550101", "00 1 212 055 0101"]) {
      expect(toE164(raw)).toBeNull();
      expect(normalizeAddress(raw)).not.toMatch(/^\+\d+$/);
    }
    // Every spelling of the same implausible number shares one canonical key.
    const key = normalizeAddress("212-055-0101");
    expect(normalizeAddress("+12120550101")).toBe(key);
    expect(normalizeAddress("0012120550101")).toBe(key);
    expect(normalizeAddress("12120550101")).toBe(key);
    // Valid NANP and non-NANP numbers are unchanged.
    expect(toE164("212-555-0101")).toBe("+12125550101");
    expect(toE164("212-515-0101")).toBe("+12125150101");
  });

  test("a NANP N11 code is not an assignable area or exchange code", () => {
    for (const raw of ["911-555-0101", "212-911-0101", "211-555-0101", "212-211-0101", "+1 (212) 911-0101", "0012129110101", "00 1 911 555 0101"]) {
      expect(toE164(raw)).toBeNull();
      expect(normalizeAddress(raw)).not.toMatch(/^\+\d+$/);
    }
    const key = normalizeAddress("212-911-0101");
    expect(normalizeAddress("+12129110101")).toBe(key);
    expect(normalizeAddress("0012129110101")).toBe(key);
    expect(normalizeAddress("12129110101")).toBe(key);
    expect(normalizeAddress("+44 (0)20 7946 0958")).toBe("+442079460958");
  });
});
