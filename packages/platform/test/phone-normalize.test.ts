import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("normalizePhone", () => {
  test("documented spellings normalize to the same E.164 number", () => {
    for (const raw of ["(212) 555-0101", "212-555-0101", "+1 212 555 0101", "+1 (212) 555-0101", "12125550101", " +12125550101 "]) {
      expect(normalizePhone(raw)).toBe("+12125550101");
    }
  });

  test("a misplaced or repeated plus is not a spelling of the number it strips to", () => {
    for (const raw of ["212+5550101", "++12125550101", "+1+2125550101", "212 555 0101+", "(+1) 212 555 0101"]) {
      expect(normalizePhone(raw)).toBeUndefined();
    }
  });

  test("555 is a directory-assistance code, not a US or Canadian area code", () => {
    for (const raw of ["555-234-5678", "+1 555 234 5678", "(555) 234-5678"]) {
      expect(normalizePhone(raw)).toBeUndefined();
    }
    // The fictional 555-01xx exchange under a real area code still normalizes.
    expect(normalizePhone("(212) 555-0101")).toBe("+12125550101");
  });
});
