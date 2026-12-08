import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("normalizePhone", () => {
  test("accepts the documented forms", () => {
    expect(normalizePhone("(212) 555-0101")).toBe("+12125550101");
    expect(normalizePhone("+1 212 555 0101")).toBe("+12125550101");
  });

  test("refuses a plus sign anywhere but the leading marker", () => {
    expect(normalizePhone("212+5550101")).toBeUndefined();
    expect(normalizePhone("++12125550101")).toBeUndefined();
    expect(normalizePhone("1+2125550101")).toBeUndefined();
  });
});
