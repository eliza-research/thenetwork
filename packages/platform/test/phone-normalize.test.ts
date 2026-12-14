import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("normalizePhone", () => {
  test("documented spellings normalize to the same E.164 number", () => {
    for (const raw of ["(212) 555-0101", "212-555-0101", "+1 212 555 0101", "+1 (212) 555-0101", "12125550101", " +12125550101 "]) {
      expect(normalizePhone(raw)).toBe("+12125550101");
    }
  });

  test("Caribbean and US-territory area codes are not US or Canadian numbers", () => {
    // 340 USVI, 670 Northern Marianas, 671 Guam, 684 American Samoa, 787/939 Puerto Rico.
    for (const raw of ["+1 340 234 5678", "+1 670 234 5678", "+1 671 234 5678", "+1 684 234 5678", "+1 787 234 5678", "+1 939 234 5678"]) {
      expect(normalizePhone(raw)).toBeUndefined();
    }
  });

  test("a misplaced or repeated plus is not a spelling of the number it strips to", () => {
    for (const raw of ["212+5550101", "++12125550101", "+1+2125550101", "212 555 0101+", "(+1) 212 555 0101"]) {
      expect(normalizePhone(raw)).toBeUndefined();
    }
  });
});
