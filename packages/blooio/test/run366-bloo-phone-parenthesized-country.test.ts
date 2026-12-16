import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-parenthesized-country", () => {
  test("bloo-phone-parenthesized-country", () => {
    expect(toE164("(+1) 212-555-0101")).toBe("+12125550101");
    expect(normalizeAddress("(+44) 20 7946 0958")).toBe("+442079460958");
    expect(toE164("+12125550101")).toBe("+12125550101");
  });
});
