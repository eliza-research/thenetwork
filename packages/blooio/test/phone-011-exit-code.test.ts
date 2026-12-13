import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("phone numbers dialled with the 011 exit code", () => {
  test("011 is read as the international prefix, like 00 and +", () => {
    expect(toE164("01144 20 7946 0958")).toBe("+442079460958");
    expect(toE164("011-44-20-7946-0958")).toBe("+442079460958");
    expect(normalizeAddress("011442079460958")).toBe(normalizeAddress("+44 20 7946 0958"));
  });

  test("a parenthesised trunk 0 after 011 is still dropped", () => {
    expect(toE164("011 33 (0)1 42 68 53 00")).toBe("+33142685300");
  });

  test("a short or zero-led 011 string is not reinterpreted", () => {
    expect(toE164("011")).toBeNull();
    expect(toE164("0110 12345678")).toBeNull();
    expect(toE164("212-555-0101")).toBe("+12125550101");
  });
});
