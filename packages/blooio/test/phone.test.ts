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
  });
});
