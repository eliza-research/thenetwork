import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("plat-phone-extension", () => {
  test("plat-phone-extension", () => {
    expect(normalizePhone("(212) 555-0101 x123")).toBe("+12125550101");
    expect(normalizePhone("212-555-0101 ext. 45")).toBe("+12125550101");
    expect(normalizePhone("212-555-0101")).toBe("+12125550101");
    expect(normalizePhone("call me maybe")).toBeUndefined();
  });
});
