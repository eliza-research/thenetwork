import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("toE164", () => {
  test("accepts a single leading plus and 00 prefix", () => {
    expect(toE164("+1 (555) 123-4567")).toBe("+15551234567");
    expect(toE164("0015551234567")).toBe("+15551234567");
    expect(normalizeAddress("+1 (555) 123-4567")).toBe("+15551234567");
  });

  test("rejects embedded or repeated plus signs", () => {
    expect(toE164("++15551234567")).toBeNull();
    expect(toE164("1+5551234567")).toBeNull();
    expect(toE164("555+1234567")).toBeNull();
    expect(normalizeAddress("+1+2125551234")).toBe("+1+2125551234");
    expect(normalizeAddress("1+2125551234")).toBe("1+2125551234");
    expect(normalizeAddress("++12125552234")).toBe("++12125552234");
    expect(normalizeAddress("555+1234567")).toBe("555+1234567");
    expect(normalizeAddress("12345")).toBe("+12345");
  });
});
