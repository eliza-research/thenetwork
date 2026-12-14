import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("platform-phone-unbalanced-parens", () => {
  test("platform-phone-unbalanced-parens", () => {
    expect(normalizePhone("(212 555-0101")).toBeUndefined();
    expect(normalizePhone("212) 555-0101")).toBeUndefined();
    expect(normalizePhone("(212) 555-0101")).toBe("+12125550101");
    expect(normalizePhone("1 (212) 555-0101")).toBe("+12125550101");
  });
});
