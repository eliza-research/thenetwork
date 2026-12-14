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
});
