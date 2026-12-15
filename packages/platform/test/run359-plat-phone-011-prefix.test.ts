import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("plat-phone-011-prefix", () => {
  test("plat-phone-011-prefix", () => {
    expect(normalizePhone("01112125550101")).toBe("+12125550101");
    expect(normalizePhone("+442071234567")).toBeUndefined();
  });
});
