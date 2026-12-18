import { describe, expect, test } from "vitest";
import { normalizePhone, usOrCanadaArea } from "../src/phone.ts";

describe("normalizePhone territory area codes", () => {
  test("US territory NANP codes are not US or Canadian geographic numbers", () => {
    // 340 USVI, 670 CNMI, 671 Guam, 684 American Samoa, 787/939 Puerto Rico.
    for (const area of ["340", "670", "671", "684", "787", "939"]) {
      expect(usOrCanadaArea(area)).toBe(false);
      expect(normalizePhone(`+1 ${area} 555 0101`)).toBeUndefined();
    }
  });

  test("US state codes including Hawaii and Alaska still normalize", () => {
    expect(normalizePhone("+1 212 555 0101")).toBe("+12125550101");
    expect(normalizePhone("+1 808 555 0101")).toBe("+18085550101");
    expect(normalizePhone("+1 907 555 0101")).toBe("+19075550101");
  });
});
