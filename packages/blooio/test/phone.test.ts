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
    expect(toE164("+62 (0)812 3456 7890")).toBe("+6281234567890");
    expect(normalizeAddress("0062 (0)812 3456 7890")).toBe(normalizeAddress("+6281234567890"));
    expect(toE164("+60 (0)12 345 6789")).toBe("+60123456789");
    expect(toE164("+66 (0)81 234 5678")).toBe("+66812345678");
    expect(toE164("+90 (0)532 123 4567")).toBe("+905321234567");
    expect(toE164("+234 (0)803 123 4567")).toBe("+2348031234567");
    expect(toE164("+972 (0)52 123 4567")).toBe("+972521234567");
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
});
