import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-tel-uri", () => {
  test("bloo-phone-tel-uri", () => {
    expect(toE164("tel:+1-212-555-0101")).toBe("+12125550101");
    expect(normalizeAddress("tel:+12125550101")).toBe("+12125550101");
    expect(toE164("+12125550101")).toBe("+12125550101");
  });
});
