import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("NANP area code", () => {
  test("a +1 number whose area code starts with 0 or 1 is not a phone number", () => {
    expect(toE164("012-345-6789")).toBeNull();
    expect(toE164("123-456-7890")).toBeNull();
    expect(toE164("+1 012 345 6789")).toBeNull();
    expect(toE164("10123456789")).toBeNull();
    expect(normalizeAddress("012-345-6789")).not.toBe("+10123456789");
  });

  test("real NANP and non-NANP numbers still normalize", () => {
    expect(toE164("212-555-0101")).toBe("+12125550101");
    expect(toE164("+44 20 7946 0958")).toBe("+442079460958");
  });
});
