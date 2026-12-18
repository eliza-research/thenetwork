import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("normalizePhone parentheses", () => {
  test("parentheses around the area code still normalize", () => {
    expect(normalizePhone("(212) 555-0101")).toBe("+12125550101");
    expect(normalizePhone("+1 (212) 555-0101")).toBe("+12125550101");
    expect(normalizePhone("212-555-0101")).toBe("+12125550101");
  });

  test("stray or doubled parentheses do not normalize", () => {
    for (const input of ["(212 555-0101", "212) 555-0101", "((212)) 555-0101", "(212) 555-0101)"]) {
      expect(normalizePhone(input)).toBeUndefined();
    }
  });
});
