import { describe, expect, test } from "vitest";
import { maskPhone, normalizePhone } from "../src/phone.ts";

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

describe("maskPhone", () => {
  test("a real number shows only its last four digits, however it is spelled", () => {
    expect(maskPhone("+12125550101")).toBe("+1 •••-•••-0101");
    expect(maskPhone("212-555-0101")).toBe("+1 •••-•••-0101");
    expect(maskPhone("+12125550101 ")).toBe("+1 •••-•••-0101");
  });

  test("a short or malformed value is masked whole, never echoed", () => {
    for (const raw of ["0101", "123", "", "ext. 0101"]) {
      expect(maskPhone(raw)).toBe("+1 •••-•••-••••");
    }
  });
});
