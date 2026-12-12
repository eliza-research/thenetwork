import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("phone normalization", () => {
  test("formatting variants of one number share a key", () => {
    expect(toE164("+1 (212) 555-0101")).toBe("+12125550101");
    expect(normalizeAddress("212-555-0101")).toBe("+12125550101");
    expect(normalizeAddress("0012125550101")).toBe("+12125550101");
  });

  test("a misplaced plus is not a spelling of the number it strips to", () => {
    for (const raw of ["212+5550101", "++12125550101", "+1+2125550101", "212 555 0101+", "00+12125550101"]) {
      expect(toE164(raw)).toBeNull();
      expect(normalizeAddress(raw)).not.toBe("+12125550101");
    }
    expect(normalizeAddress("555+0101")).not.toBe("+5550101");
  });
});
