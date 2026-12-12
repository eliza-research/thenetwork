import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("phone numbers written with an extension", () => {
  test("reads the base number as the same E.164 recipient", () => {
    expect(toE164("+1 (555) 123-4567 ext. 89")).toBe("+15551234567");
    expect(toE164("555-123-4567 x89")).toBe("+15551234567");
    expect(toE164("+15551234567;ext=89")).toBe("+15551234567");
    expect(normalizeAddress("+1 (555) 123-4567 ext. 89")).toBe(normalizeAddress("+15551234567"));
    expect(toE164("+1 (555) 123-4567")).toBe("+15551234567");
  });

  test("an extension alone is still not a phone number", () => {
    expect(toE164("ext. 89")).toBeNull();
    expect(toE164("call me maybe")).toBeNull();
  });
});
