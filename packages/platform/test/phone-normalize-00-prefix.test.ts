import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("normalizePhone 00 international prefix", () => {
  test("the 00 international prefix spells the same +1 number", () => {
    for (const raw of ["0012125550101", "00 1 212 555 0101", "001 (212) 555-0101"]) {
      expect(normalizePhone(raw)).toBe("+12125550101");
    }
    // 00 still names a country code: another country, or no country code, is not a +1 number.
    for (const raw of ["0044 20 7946 0958", "002125550101", "00012125550101"]) {
      expect(normalizePhone(raw)).toBeUndefined();
    }
  });
});
