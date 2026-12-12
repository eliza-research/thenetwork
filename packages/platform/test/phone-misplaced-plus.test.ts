import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("normalizePhone plus placement", () => {
  test("a misplaced or repeated plus is not a spelling of the number it strips to", () => {
    for (const raw of ["212+5550101", "++12125550101", "+1+2125550101", "212 555 0101+", "(212)+555-0101"]) {
      expect(normalizePhone(raw), raw).toBeUndefined();
    }
  });

  test("the accepted spellings still normalize to the same E.164 number", () => {
    for (const raw of ["(212) 555-0101", "212-555-0101", "+1 212 555 0101", "12125550101", "  +1 (212) 555-0101  "]) {
      expect(normalizePhone(raw), raw).toBe("+12125550101");
    }
  });

  test("other country codes and non-NANP shapes stay refused", () => {
    expect(normalizePhone("+44 20 7946 0958")).toBeUndefined();
    expect(normalizePhone("112-555-0101")).toBeUndefined();
    expect(normalizePhone("212-155-0101")).toBeUndefined();
  });
});
