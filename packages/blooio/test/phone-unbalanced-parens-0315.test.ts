import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("phone normalization with unbalanced parentheses", () => {
  test("a stray parenthesis is not a spelling of the number", () => {
    for (const raw of ["(212 555-0101", "212) 555-0101", "+1 ((212) 555-0101"]) {
      expect(toE164(raw)).toBeNull();
      expect(normalizeAddress(raw)).not.toBe("+12125550101");
    }
  });

  test("balanced parentheses still normalize", () => {
    expect(toE164("+1 (212) 555-0101")).toBe("+12125550101");
    expect(normalizeAddress("(212) 555-0101")).toBe("+12125550101");
  });
});
