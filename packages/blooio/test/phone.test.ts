import { describe, expect, it } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("toE164", () => {
  it("normalizes valid NANP and international phone numbers", () => {
    expect(toE164("+1 (555) 123-4567")).toBe("+15551234567");
    expect(toE164("555-123-4567")).toBe("+15551234567");
    expect(toE164("0044 20 7946 0958")).toBe("+442079460958");
  });

  it("rejects repeated or embedded plus signs", () => {
    expect(toE164("++15551234567")).toBeNull();
    expect(toE164("+1+555+1234567")).toBeNull();
    expect(toE164("1+555-123-4567")).toBeNull();
    expect(normalizeAddress("+1 (555) 123-4567")).toBe("+15551234567");
  });
});
