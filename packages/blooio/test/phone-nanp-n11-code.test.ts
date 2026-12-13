import { describe, expect, test } from "vitest";
import { toE164 } from "../src/phone.ts";
describe("toE164 NANP N11 codes", () => {
  test("N11 service codes as area code or exchange are rejected, real numbers pass", () => {
    expect(toE164("911-555-0101")).toBeNull();
    expect(toE164("(211) 555-0101")).toBeNull();
    expect(toE164("1-411-555-0101")).toBeNull();
    expect(toE164("+1 911-555-0101")).toBeNull();
    expect(toE164("212-911-0101")).toBeNull();
    expect(toE164("2124110101")).toBeNull();
    expect(toE164("+1 212-311-0101")).toBeNull();
    expect(toE164("212-555-0101")).toBe("+12125550101");
    expect(toE164("212-555-0111")).toBe("+12125550111");
    expect(toE164("+44 20 7946 0958")).toBe("+442079460958");
  });
});
